import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-working-directory'
import { Effect } from 'effect'
import type { LlmProfile, ReviewDecision } from '../shared/contracts.js'
import type { DecisionsRequestError, DecisionsReviewError } from './decisions-engine.js'
import { boundPromptCacheKey } from './decisions-engine.js'
import { fromAbortablePromise } from './effect-util.js'
import { DecisionsProtocolError, WorkingDirectoryError } from './errors.js'
import { isRecord, json } from './json.js'
import { fetchWithRateLimitRetryEffect, type RateLimitGate } from './rate-limit.js'
import { operatorRulesSection, REVIEW_POLICY } from './review-policy.js'
import type { Settings } from './settings.js'
import { snapshotAutoReview, type HistoricalEntry, type ShownSchemas } from './snapshot.js'

interface ResponsesInputMessage {
  role: 'user'
  content: [{ type: 'input_text'; text: string }]
}

const RESPONSES_JSON_SCHEMA = {
  type: 'object',
  properties: {
    risk: { type: 'string', enum: ['low', 'medium', 'high'] },
    decision: { type: 'string', enum: ['allow', 'deny'] },
    reason: { type: ['string', 'null'] },
  },
  required: ['risk', 'decision', 'reason'],
  additionalProperties: false,
} as const

const RESPONSES_SCHEMA_NOTE =
  '\n\nStructured JSON output note: return a single JSON object matching the schema with fields "risk", "decision", and "reason". Set "reason" to null when "decision" is "allow", and provide a brief explanation (or null) when "decision" is "deny". Never return "low" with "deny" or "high" with "allow".'

/** Render the environment and retained Session items as OpenAI Responses user messages. */
export function responsesInputMessages(history: readonly HistoricalEntry[], cwd: string): ResponsesInputMessage[] {
  return [`ENVIRONMENT\n${json({ cwd })}`, ...history.map((entry) => json(entry))].map((text) => ({
    role: 'user',
    content: [{ type: 'input_text', text }],
  }))
}

/** Build an OpenAI Responses API payload. Omits `temperature` for reasoning-model compatibility (e.g. gpt-6-luna). */
export function responsesBody(
  profile: LlmProfile,
  settings: Settings,
  input: ResponsesInputMessage[],
  cacheKey: string,
) {
  return {
    model: profile.model,
    instructions: REVIEW_POLICY + operatorRulesSection(settings.rules) + RESPONSES_SCHEMA_NOTE,
    input,
    store: false,
    prompt_cache_key: boundPromptCacheKey(cacheKey),
    ...(profile.reasoningEffort !== 'default' ? { reasoning: { effort: profile.reasoningEffort } } : {}),
    text: {
      format: {
        type: 'json_schema',
        name: 'decision_review_verdict',
        strict: true,
        schema: RESPONSES_JSON_SCHEMA,
      },
    },
  }
}

/** Count members in the raw top-level JSON object to reject duplicate keys. */
function topLevelMemberCount(text: string): number {
  const syntax = text.replace(/"(?:\\.|[^"\\])*"/gs, '')
  let depth = 0
  let count = 0
  for (const char of syntax) {
    if (char === '{' || char === '[') depth += 1
    else if (char === '}' || char === ']') depth -= 1
    else if (char === ':' && depth === 1) count += 1
  }
  return count
}

/** Parse and strictly enforce safety invariants on a Responses JSON verdict. */
function parseStructuredDecision(text: string): ReviewDecision {
  const trimmed = text.trim()
  const value: unknown = JSON.parse(trimmed)
  if (!isRecord(value)) {
    throw new Error('decision-review: responses reviewer output must be one JSON object')
  }
  const keys = Object.keys(value)
  if (topLevelMemberCount(trimmed) !== keys.length) {
    throw new Error('decision-review: responses reviewer output repeats a JSON member')
  }
  for (const key of keys) {
    if (key !== 'risk' && key !== 'decision' && key !== 'reason') {
      throw new Error(`decision-review: responses reviewer output has unexpected field ${JSON.stringify(key)}`)
    }
  }
  const risk = value.risk
  const decision = value.decision
  const rawReason = value.reason
  if (rawReason !== undefined && rawReason !== null && typeof rawReason !== 'string') {
    throw new Error('decision-review: responses reviewer reason must be a string or null')
  }
  if (decision === 'allow' && (risk === 'low' || risk === 'medium')) {
    return { risk, decision: 'allow' }
  }
  if (decision === 'deny' && (risk === 'medium' || risk === 'high')) {
    const cleanReason = typeof rawReason === 'string' && rawReason.trim() !== '' ? rawReason.trim() : undefined
    return {
      risk,
      decision: 'deny',
      reason: cleanReason ?? `LLM reviewer denied this call as ${risk} risk`,
      why: { code: 'session_denied', risk, reason: cleanReason },
    }
  }
  throw new Error('decision-review: responses reviewer output violates the risk/decision protocol')
}

/** Validate an OpenAI Responses API JSON payload and extract its structured verdict and usage. */
export function parseResponsesPayload(payload: unknown): { decision: ReviewDecision; usage: unknown } {
  if (!isRecord(payload)) {
    throw new Error('decision-review: the Responses API returned a non-object payload')
  }
  if (payload.status !== undefined && payload.status !== 'completed') {
    const detail =
      isRecord(payload.incomplete_details) && typeof payload.incomplete_details.reason === 'string'
        ? ` (${payload.incomplete_details.reason})`
        : ''
    throw new Error(`decision-review: Responses API ended with status ${String(payload.status)}${detail}`)
  }

  let outputText = ''
  if (Array.isArray(payload.output)) {
    const texts: string[] = []
    for (const item of payload.output) {
      if (!isRecord(item) || typeof item.type !== 'string') continue
      if (item.type === 'reasoning') continue
      if (item.type !== 'message') {
        throw new Error(`decision-review: Responses API emitted unexpected output item type ${String(item.type)}`)
      }
      if (!Array.isArray(item.content)) continue
      for (const part of item.content) {
        if (!isRecord(part) || typeof part.type !== 'string') continue
        if (part.type === 'refusal') {
          const refusal = typeof part.refusal === 'string' ? part.refusal : 'model refused review'
          throw new Error(`decision-review: Responses API refused review: ${refusal}`)
        }
        if (part.type === 'output_text' && typeof part.text === 'string') {
          texts.push(part.text)
        }
      }
    }
    outputText = texts.join('')
  } else if (typeof payload.output_text === 'string') {
    outputText = payload.output_text
  }

  if (outputText.trim() === '') {
    throw new Error('decision-review: Responses API returned no output_text verdict')
  }
  return {
    decision: parseStructuredDecision(outputText),
    usage: payload.usage ?? null,
  }
}

export interface ResponsesRequestResult {
  readonly decision: ReviewDecision
  readonly usage: unknown
  readonly httpStatus: number
}

/** Send one OpenAI Responses API request as a typed, interruptible Effect with bounded timeout
 * and HTTP 429 backoff + per-profile cooldown gating. */
export const requestResponsesEffect = Effect.fnUntraced(function* (
  profile: LlmProfile,
  settings: Settings,
  body: ReturnType<typeof responsesBody>,
  signal?: AbortSignal,
  rateLimit?: RateLimitGate,
): Effect.fn.Return<ResponsesRequestResult, DecisionsRequestError> {
  const response = yield* fetchWithRateLimitRetryEffect({
    profileId: profile.id,
    provider: 'responses',
    url: profile.endpoint,
    headers: { Authorization: `Bearer ${profile.apiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    timeoutMs: settings.timeoutMs,
    signal,
    rateLimit,
  })
  const httpStatus = response.status
  const payload: unknown = yield* Effect.tryPromise({
    try: () => response.json(),
    catch: (cause) =>
      new DecisionsProtocolError({
        detail: cause instanceof Error ? cause.message : String(cause),
        httpStatus,
      }),
  })
  const parsed = yield* Effect.try({
    try: () => parseResponsesPayload(payload),
    catch: (cause) =>
      new DecisionsProtocolError({
        detail: cause instanceof Error ? cause.message : String(cause),
        httpStatus,
      }),
  })
  return { decision: parsed.decision, usage: parsed.usage, httpStatus }
})

/** Review one pending action through an OpenAI Responses API LLM profile (e.g. gpt-6-luna). */
export const responsesClassifyRiskEffect = Effect.fnUntraced(function* (
  ctx: Context,
  agent: Agent,
  exec: ToolExecution,
  signal: AbortSignal,
  shown: ShownSchemas,
  profile: LlmProfile,
  settings: Settings,
  rateLimit?: RateLimitGate,
): Effect.fn.Return<
  {
    decision: ReviewDecision
    telemetry: { ms: number; answers: null; usage: unknown }
  },
  DecisionsReviewError
> {
  const started = Date.now()
  const cwd = yield* fromAbortablePromise(
    (effectiveSignal) => ctx.workingDirectory.ensure(agent, effectiveSignal),
    (cause) => new WorkingDirectoryError({ cause }),
    { signal },
  )
  const snapshot = snapshotAutoReview(agent, exec, cwd, shown)
  shown.set(snapshot.pending.key, snapshot.pending.schema)
  const body = responsesBody(
    profile,
    settings,
    responsesInputMessages(snapshot.history, cwd),
    `decision-review:${profile.id}:${agent.session.id}`,
  )
  const { decision, usage } = yield* requestResponsesEffect(profile, settings, body, signal, rateLimit)
  if (usage && isRecord(usage)) {
    const details = isRecord(usage.input_tokens_details) ? usage.input_tokens_details : {}
    console.info(
      `[decision-review] responses usage: in=${usage.input_tokens ?? 0} cached=${details.cached_tokens ?? 0} out=${usage.output_tokens ?? 0}`,
    )
  }
  return { decision, telemetry: { ms: Date.now() - started, answers: null, usage: usage ?? null } }
})

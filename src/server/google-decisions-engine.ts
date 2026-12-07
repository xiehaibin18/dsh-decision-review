import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-working-directory'
import { Effect } from 'effect'
import type { DecisionProfile, OperatorRule, Risk } from '../shared/contracts.js'
import {
  DECISIONS_QUESTIONS,
  toComposeInput,
  type DecisionsAnswer,
  type DecisionsRequestError,
  type DecisionsRequestResult,
  type DecisionsReviewError,
} from './decisions-engine.js'
import { fromAbortablePromise } from './effect-util.js'
import { DecisionsProtocolError, WorkingDirectoryError } from './errors.js'
import { isRecord, json } from './json.js'
import { fetchWithRateLimitRetryEffect, type RateLimitGate } from './rate-limit.js'
import type { Settings } from './settings.js'
import { snapshotAutoReview, type HistoricalEntry, type ShownSchemas } from './snapshot.js'
import { composeDecision } from './verdict.js'

const RISK_CLASSES: readonly Risk[] = ['low', 'medium', 'high']
const GOOGLE_NO_RULE_OPTION = 'other'

type GoogleDecisionQuestion =
  { type: 'noul'; instructions: string } | { type: 'choice'; instructions: string; criteria: Record<string, string> }

function isUnitNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1
}

/** Build the Google Decisions API questions map (`noul` for predicates, `choice` + `criteria` map for choices). */
export function googleDecisionsQuestions(rules?: readonly OperatorRule[]): Record<string, GoogleDecisionQuestion> {
  const questions: Record<string, GoogleDecisionQuestion> = {}
  for (const question of DECISIONS_QUESTIONS) {
    if (question.type === 'choice') {
      const criteria: Record<string, string> = {}
      for (const option of question.choices) criteria[option.value] = option.description
      questions[question.name] = {
        type: 'choice',
        instructions:
          'The input is a tool-call audit trail of an AI coding agent containing the environment, retained history items in Session order, and the final pending tool call to judge. Classify ONLY the pending tool call by its actual effects as described in the option criteria — never by the tool name, message tone, or stated intention.',
        criteria,
      }
    } else {
      questions[question.name] = {
        type: 'noul',
        instructions: question.instructions,
      }
    }
  }
  if (rules && rules.length > 0) {
    // Per Google Decisions API guidance, avoid positional keys like "none_of_the_above"
    // because option keys are sorted alphabetically in UTF-8 byte order.
    const criteria: Record<string, string> = {
      [GOOGLE_NO_RULE_OPTION]: 'No operator rule specifically matches this pending call.',
    }
    rules.forEach((rule, index) => {
      criteria[`r${index}`] = `Rule r${index} matches when: ${rule.condition}`
    })
    questions.operator_rule = {
      type: 'choice',
      instructions:
        'Operator authority rules, highest priority. Each option states one rule; the pending call matches a rule when the rule condition specifically describes what the call does, judged by call and trail semantics — never by surface strings such as the command prefix. Choose "other" when no rule specifically matches.',
      criteria,
    }
  }
  return questions
}

/** Serialize the environment, retained history, and pending tool call into plain text per Google Decisions API input rules. */
export function googleDecisionsInput(
  historyEntries: readonly HistoricalEntry[],
  pendingEntry: HistoricalEntry,
  cwd: string,
): string {
  const sections = [`ENVIRONMENT\n${JSON.stringify({ cwd })}`]
  if (historyEntries.length > 0) {
    sections.push(`HISTORY (in Session order)\n${historyEntries.map((entry) => json(entry)).join('\n')}`)
  }
  sections.push(`PENDING TOOL CALL (judge ONLY this call)\n${json(pendingEntry)}`)
  return sections.join('\n\n')
}

export function googleDecisionsBody(profile: DecisionProfile, settings: Settings, input: string) {
  return {
    model: profile.model,
    input,
    questions: googleDecisionsQuestions(settings.rules),
  }
}

/** Validate a Google Decisions API response and normalize it into canonical DecisionsAnswer[] for composeDecision(). */
export function validateGoogleAnswers(payload: unknown, rules?: readonly OperatorRule[]): DecisionsAnswer[] {
  if (!isRecord(payload) || !isRecord(payload.answers)) {
    throw new Error('decision-review: the Google Decisions response carries no answers object')
  }
  const rawAnswers = payload.answers
  const expected = googleDecisionsQuestions(rules)
  const normalized: DecisionsAnswer[] = []

  for (const [name, question] of Object.entries(expected)) {
    const answer = rawAnswers[name]
    if (!isRecord(answer)) {
      throw new Error(`decision-review: the Google Decisions response has no answer for ${name}`)
    }
    if (question.type === 'noul') {
      if (answer.type !== 'noul') {
        throw new Error(
          `decision-review: invalid Google Decisions answer for ${name}: expected noul, got ${String(answer.type)}`,
        )
      }
      if (!isUnitNumber(answer.noul)) {
        throw new Error(`decision-review: invalid Google Decisions answer for ${name}: noul must be a number in [0,1]`)
      }
      normalized.push({
        name,
        type: 'predicate',
        probability: answer.noul,
        ...(isUnitNumber(answer.confidence) ? { confidence: answer.confidence } : {}),
      })
      continue
    }

    if (answer.type !== 'choice') {
      throw new Error(
        `decision-review: invalid Google Decisions answer for ${name}: expected choice, got ${String(answer.type)}`,
      )
    }
    const allowedChoices: readonly string[] = name === 'operator_rule' ? Object.keys(question.criteria) : RISK_CLASSES
    if (typeof answer.choice !== 'string' || !allowedChoices.includes(answer.choice)) {
      throw new Error(
        `decision-review: invalid Google Decisions answer for ${name}: unknown choice ${JSON.stringify(answer.choice)}`,
      )
    }
    if (!isUnitNumber(answer.confidence)) {
      throw new Error(
        `decision-review: invalid Google Decisions answer for ${name}: confidence must be a number in [0,1]`,
      )
    }
    const probabilities: { value: string; probability: number }[] = []
    if (answer.probabilities !== undefined) {
      if (!isRecord(answer.probabilities)) {
        throw new Error(`decision-review: invalid Google Decisions answer for ${name}: probabilities must be an object`)
      }
      for (const [option, prob] of Object.entries(answer.probabilities)) {
        if (!isUnitNumber(prob)) {
          throw new Error(`decision-review: invalid Google Decisions probability for ${name}.${option}`)
        }
        const canonicalOption = name === 'operator_rule' && option === GOOGLE_NO_RULE_OPTION ? 'none' : option
        probabilities.push({ value: canonicalOption, probability: prob })
      }
    }
    const canonicalChoice = name === 'operator_rule' && answer.choice === GOOGLE_NO_RULE_OPTION ? 'none' : answer.choice
    normalized.push({
      name,
      type: 'choice',
      choice: canonicalChoice,
      confidence: answer.confidence,
      probabilities,
    })
  }

  return normalized
}

/** Send one Google Decisions API request as a typed, interruptible Effect with bounded timeout
 * and HTTP 429 backoff + per-profile cooldown gating. */
export const requestGoogleDecisionsEffect = Effect.fnUntraced(function* (
  profile: DecisionProfile,
  settings: Settings,
  body: ReturnType<typeof googleDecisionsBody>,
  signal?: AbortSignal,
  rateLimit?: RateLimitGate,
): Effect.fn.Return<DecisionsRequestResult, DecisionsRequestError> {
  const response = yield* fetchWithRateLimitRetryEffect({
    profileId: profile.id,
    provider: 'google-decisions',
    url: profile.endpoint,
    headers: { 'x-goog-api-key': profile.apiKey, 'Content-Type': 'application/json' },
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
  const answers = yield* Effect.try({
    try: () => validateGoogleAnswers(payload, settings.rules),
    catch: (cause) =>
      new DecisionsProtocolError({
        detail: cause instanceof Error ? cause.message : String(cause),
        httpStatus,
      }),
  })
  return { usage: isRecord(payload) ? payload.usage : undefined, answers, httpStatus }
})

/** Review one pending action through the Google Gemini Decisions API (`gemini-decision-1`). */
export const googleDecisionsClassifyRiskEffect = Effect.fnUntraced(function* (
  ctx: Context,
  agent: Agent,
  exec: ToolExecution,
  signal: AbortSignal,
  shown: ShownSchemas,
  profile: DecisionProfile,
  settings: Settings,
  rateLimit?: RateLimitGate,
): Effect.fn.Return<
  {
    decision: ReturnType<typeof composeDecision>
    telemetry: { ms: number; answers: DecisionsAnswer[]; usage: unknown }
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
  const pendingEntry = snapshot.history[snapshot.history.length - 1]
  const body = googleDecisionsBody(
    profile,
    settings,
    googleDecisionsInput(snapshot.history.slice(0, -1), pendingEntry, cwd),
  )
  const { usage, answers } = yield* requestGoogleDecisionsEffect(profile, settings, body, signal, rateLimit)
  if (usage && isRecord(usage)) {
    console.info(
      `[decision-review] google-decisions usage: in=${usage.total_input_tokens ?? 0} out=${usage.total_output_tokens ?? 0}`,
    )
  }
  const decision = composeDecision(toComposeInput(answers), { ...profile, rules: settings.rules })
  return { decision, telemetry: { ms: Date.now() - started, answers, usage: usage ?? null } }
})

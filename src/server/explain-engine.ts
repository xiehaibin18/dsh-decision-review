import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type {
  AssistantMessage,
  GenerateOptions,
  MessageId,
  RequestMessage,
  StreamChunk,
  TokenUsage,
  ToolCallBlock,
  ToolCallId,
  ToolResultMessage,
  UserMessage,
} from '@deepseek-ai/dsh-llm'

declare module '@deepseek-ai/dsh-llm/types' {
  interface LlmRequestPurposeMap {
    'decision-review-explain': true
  }
}
import type { Session } from '@deepseek-ai/dsh-session'
import { Effect } from 'effect'
import {
  formatVisibleWorkdir,
  type ExplainResponse,
  type ExplainUsageSummary,
  type PendingReview,
} from '../shared/contracts.js'
import { fromAbortablePromise, isTimeoutReason } from './effect-util.js'
import { RouteRequestError } from './errors.js'

const EXPLAIN_PURPOSE = 'decision-review-explain'
const MAX_CAPTURED_SESSIONS = 128
const EXPLAIN_MAX_CHARS = 1200
const EXPLAIN_STREAM_CAP_CHARS = 2400

const TOOL_REJECTION_NOTICE = {
  en: 'Your previous reply attempted to call a tool. Tool calls are disabled for this explanation: reply with plain text only.',
  zh: '你上一次回复试图调用工具。当前解释模式禁止调用任何工具，请直接输出纯文本解释。',
} as const

export interface ExplainCallContext {
  readonly rootCallId: string
  readonly assistantMessage: AssistantMessage | null
}

function normalizeSessionId(sessionId: string): string {
  return String(sessionId).replace(/^session-/, '')
}

/** Clone a GenerateOptions snapshot without its non-cloneable AbortSignal. */
function cloneGenerateOptions(options: GenerateOptions): GenerateOptions {
  const { signal: _signal, ...rest } = options
  return structuredClone(rest)
}

/** Find the session's AssistantMessage that emitted `rootCallId`, if already recorded. */
export function findAssistantMessageForCall(session: Session, rootCallId: string): AssistantMessage | null {
  const events = session.snapshotEvents()
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]
    if (event.type !== 'assistant/message') continue
    const message = event.data.message
    const matched = message.content.some((block) => block.type === 'tool-call' && String(block.id) === rootCallId)
    if (matched) return structuredClone(message)
  }
  return null
}

export interface ExplainContextStore {
  /** Passively capture one ordinary conversation `llm/stream` request for later prompt-cache reuse. */
  captureRequest(options: GenerateOptions): void
  /** Track our own explain requests so `llm/stream` capture never feeds back on itself. */
  isOwnRequest(options: GenerateOptions): boolean
  markOwnRequest(options: GenerateOptions): void
  /** Read the most recent captured conversation request for a session. */
  getCapturedRequest(sessionId: string): GenerateOptions | null
  /** Store the assistant message context associated with a pending review call. */
  stageCall(sessionId: string, callId: string, context: ExplainCallContext): void
  getCall(sessionId: string, callId: string): ExplainCallContext | null
  /** Signal that aborts as soon as the pending call settles, cancels, or times out. */
  getCallSignal(sessionId: string, callId: string): AbortSignal | null
  clearCall(sessionId: string, callId: string): void
  clearSession(sessionId: string): void
  clearAll(): void
}

const PENDING_CALL_SETTLED = 'decision-review:pending-call-settled'

interface StagedExplainCall {
  readonly context: ExplainCallContext
  readonly controller: AbortController
}

/** Bounded in-memory store holding latest main-session LLM request snapshots and pending assistant messages. */
export function createExplainContextStore(): ExplainContextStore {
  const requestsBySession = new Map<string, GenerateOptions>()
  const callsBySession = new Map<string, Map<string, StagedExplainCall>>()
  const ownRequests = new WeakSet<GenerateOptions>()

  function abortCalls(calls: Map<string, StagedExplainCall> | undefined): void {
    if (!calls) return
    for (const entry of calls.values()) {
      if (!entry.controller.signal.aborted) entry.controller.abort(PENDING_CALL_SETTLED)
    }
  }

  function evictOverflow(): void {
    while (requestsBySession.size > MAX_CAPTURED_SESSIONS) {
      const oldest = requestsBySession.keys().next().value
      if (oldest === undefined) break
      requestsBySession.delete(oldest)
      abortCalls(callsBySession.get(oldest))
      callsBySession.delete(oldest)
    }
  }

  return {
    captureRequest(options) {
      if (typeof options.sessionId !== 'string' || options.sessionId === '') return
      if (options.purpose !== undefined || ownRequests.has(options)) return
      const key = normalizeSessionId(options.sessionId)
      try {
        const snapshot = cloneGenerateOptions(options)
        // Refresh insertion order for LRU eviction.
        requestsBySession.delete(key)
        requestsBySession.set(key, snapshot)
        evictOverflow()
      } catch {
        /* Best-effort passive capture must never affect the main conversation stream. */
      }
    },
    isOwnRequest(options) {
      return ownRequests.has(options)
    },
    markOwnRequest(options) {
      ownRequests.add(options)
    },
    getCapturedRequest(sessionId) {
      return requestsBySession.get(normalizeSessionId(sessionId)) ?? null
    },
    stageCall(sessionId, callId, context) {
      const key = normalizeSessionId(sessionId)
      let calls = callsBySession.get(key)
      if (!calls) {
        calls = new Map()
        callsBySession.set(key, calls)
      }
      const id = String(callId)
      const previous = calls.get(id)
      if (previous && !previous.controller.signal.aborted) {
        previous.controller.abort(PENDING_CALL_SETTLED)
      }
      calls.set(id, { context, controller: new AbortController() })
    },
    getCall(sessionId, callId) {
      return callsBySession.get(normalizeSessionId(sessionId))?.get(String(callId))?.context ?? null
    },
    getCallSignal(sessionId, callId) {
      return callsBySession.get(normalizeSessionId(sessionId))?.get(String(callId))?.controller.signal ?? null
    },
    clearCall(sessionId, callId) {
      const key = normalizeSessionId(sessionId)
      const calls = callsBySession.get(key)
      if (!calls) return
      const id = String(callId)
      const entry = calls.get(id)
      if (entry && !entry.controller.signal.aborted) entry.controller.abort(PENDING_CALL_SETTLED)
      calls.delete(id)
      if (calls.size === 0) callsBySession.delete(key)
    },
    clearSession(sessionId) {
      const key = normalizeSessionId(sessionId)
      requestsBySession.delete(key)
      abortCalls(callsBySession.get(key))
      callsBySession.delete(key)
    },
    clearAll() {
      requestsBySession.clear()
      for (const calls of callsBySession.values()) abortCalls(calls)
      callsBySession.clear()
    },
  }
}

/** Describe the paused tool call factually for the user explanation prompt — never includes reviewer scores or verdict. */
function describeOperationForExplain(pending: PendingReview): string {
  const lines: string[] = [
    `Tool: ${pending.tool}${pending.isPtcInner ? ' (inner call inside run_code)' : ''}`,
    `Kind: ${pending.action.kind}`,
  ]
  if (pending.action.target) lines.push(`Target: ${pending.action.target}`)
  if (pending.action.workdir) lines.push(`Working directory: ${formatVisibleWorkdir(pending.action.workdir)}`)
  if (pending.action.edit) {
    const { oldText, newText, replaceAll } = pending.action.edit
    lines.push(`Edit scope: ${replaceAll ? 'replace all matches' : 'replace single match'}`)
    if (oldText !== undefined) lines.push(`Original text:\n${oldText}`)
    if (newText !== undefined)
      lines.push(newText === '' ? 'Replacement text: <empty / delete>' : `Replacement text:\n${newText}`)
  }
  if (pending.action.detail) {
    lines.push(`Operation content:\n${pending.action.detail}`)
  }
  return lines.join('\n')
}

function buildExplainInstruction(pending: PendingReview, locale: 'en' | 'zh', retryNotice?: string): string {
  const operation = describeOperationForExplain(pending)
  const instruction =
    locale === 'zh'
      ? [
          '下面这个即将执行的工具调用目前处于暂停待确认状态：',
          '',
          operation,
          '',
          '请用 1 到 2 句简洁、客观的中文大白话向我说明这个操作具体在做什么：包括它的直接目的、会读取或修改哪些本地对象/路径/外部地址，以及可能产生的实际变更。',
          '要求：只陈述客观事实；不要猜测为什么暂停确认，不要替我判断是否应该放行或拒绝，不要调用任何工具，直接输出纯文本。',
        ].join('\n')
      : [
          'The following tool call is currently paused awaiting my confirmation:',
          '',
          operation,
          '',
          'In 1 to 2 concise, objective sentences of plain English, explain what this operation actually does: its immediate purpose, which local files/state or external endpoints it reads or modifies, and any concrete side effects.',
          'Rules: state only objective facts; do not speculate about why confirmation was requested, do not recommend allowing or rejecting, and do not call any tools. Reply with plain text only.',
        ].join('\n')
  return retryNotice ? `${instruction}\n\n${retryNotice}` : instruction
}

function makePausedToolResult(callId: ToolCallId, isTargetRoot: boolean): ToolResultMessage {
  return {
    id: randomUUID() as MessageId,
    role: 'tool',
    toolCallId: callId,
    source: { kind: 'tool', callId },
    content: [
      {
        type: 'text',
        text: isTargetRoot
          ? '[Execution paused before running: awaiting user confirmation.]'
          : '[Execution paused: not run yet.]',
      },
    ],
  }
}

function makeExplainUserMessage(text: string): UserMessage {
  return {
    id: randomUUID() as MessageId,
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text }],
  }
}

/**
 * Assemble a cache-preserving replay request:
 * `[...snapshot.messages, assistant(tool_call), ...neutral tool_results, objective user question]`
 * (falling back to `[...snapshot.messages, objective user question]` if the assistant message is unavailable).
 */
export function buildExplainRequest(input: {
  readonly snapshot: GenerateOptions
  readonly pending: PendingReview
  readonly callContext: ExplainCallContext | null
  readonly locale: 'en' | 'zh'
  readonly retry?: boolean
}): GenerateOptions {
  const request = cloneGenerateOptions(input.snapshot)
  request.purpose = EXPLAIN_PURPOSE
  const baseMessages: RequestMessage[] = [...request.messages]
  const assistant = input.callContext?.assistantMessage ?? null
  const toolCalls = assistant
    ? assistant.content.filter((block): block is ToolCallBlock => block.type === 'tool-call')
    : []

  if (assistant !== null && toolCalls.length > 0) {
    const alreadyPresent = baseMessages.some((msg) => msg.id === assistant.id)
    if (!alreadyPresent) baseMessages.push(structuredClone(assistant))
    const rootCallId = input.callContext?.rootCallId ?? input.pending.callId
    for (const tc of toolCalls) {
      baseMessages.push(makePausedToolResult(tc.id, String(tc.id) === rootCallId))
    }
  }

  const prompt = buildExplainInstruction(
    input.pending,
    input.locale,
    input.retry ? TOOL_REJECTION_NOTICE[input.locale] : undefined,
  )
  baseMessages.push(makeExplainUserMessage(prompt))
  request.messages = baseMessages
  return request
}

function summarizeExplainUsage(usage: TokenUsage | null): ExplainUsageSummary | null {
  if (!usage) return null
  const nonNeg = (value: unknown): number | null =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
  const rawInput = nonNeg(usage.inputTokens)
  const outputTokens = nonNeg(usage.outputTokens)
  if (rawInput === null && outputTokens === null) return null
  const cachedTokens = rawInput !== null ? (nonNeg(usage.cacheReadTokens) ?? 0) : 0
  const cacheWriteTokens = rawInput !== null ? (nonNeg(usage.cacheWriteTokens) ?? 0) : 0
  const inputTokens = (rawInput ?? 0) + cachedTokens + cacheWriteTokens
  return {
    inputTokens,
    cachedTokens,
    outputTokens: outputTokens ?? 0,
    cacheHitRate: inputTokens > 0 ? Math.min(100, Math.round((100 * cachedTokens) / inputTokens)) : null,
  }
}

type StreamAttemptOutcome =
  | { readonly kind: 'ok'; readonly text: string; readonly usage: TokenUsage | null }
  | { readonly kind: 'tool_call'; readonly usage: TokenUsage | null }
  | { readonly kind: 'error'; readonly detail: string }

async function collectPlainTextAttempt(
  stream: AsyncIterable<StreamChunk>,
  abortAttempt: () => void,
): Promise<StreamAttemptOutcome> {
  const textByIndex = new Map<number, string>()
  let usage: TokenUsage | null = null
  let totalChars = 0

  for await (const chunk of stream) {
    if (chunk.type === 'text-delta') {
      const next = (textByIndex.get(chunk.index) ?? '') + chunk.text
      textByIndex.set(chunk.index, next)
      totalChars += chunk.text.length
      if (totalChars > EXPLAIN_STREAM_CAP_CHARS) {
        abortAttempt()
        return { kind: 'ok', text: [...textByIndex.values()].join(''), usage }
      }
      continue
    }
    if (chunk.type === 'block-end' && chunk.block.type === 'text') {
      const streamed = textByIndex.get(chunk.index)
      if (!streamed) {
        textByIndex.set(chunk.index, chunk.block.text)
        totalChars += chunk.block.text.length
      }
      continue
    }
    if (chunk.type === 'tool-call-delta' || (chunk.type === 'block-end' && chunk.block.type === 'tool-call')) {
      abortAttempt()
      return { kind: 'tool_call', usage }
    }
    if (chunk.type === 'usage') {
      usage = chunk.usage
      continue
    }
    if (chunk.type === 'finish') {
      if (chunk.reason.kind === 'stop') {
        return { kind: 'ok', text: [...textByIndex.values()].join(''), usage }
      }
      if (chunk.reason.kind === 'tool-calls') {
        return { kind: 'tool_call', usage }
      }
      if (chunk.reason.kind === 'max-tokens') {
        const text = [...textByIndex.values()].join('')
        return text.trim().length > 0
          ? { kind: 'ok', text, usage }
          : { kind: 'error', detail: 'explanation stream hit max-tokens with no text' }
      }
      const message =
        'failure' in chunk.reason && chunk.reason.failure?.message ? chunk.reason.failure.message : chunk.reason.kind
      return { kind: 'error', detail: `explanation stream ended with ${message}` }
    }
  }
  return { kind: 'error', detail: 'explanation stream ended without a completion event' }
}

function normalizeExplanation(raw: string): string | null {
  const cleaned = raw
    .trim()
    .replace(/\s+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
  if (cleaned.length === 0) return null
  return cleaned.length > EXPLAIN_MAX_CHARS ? `${cleaned.slice(0, EXPLAIN_MAX_CHARS - 1).trimEnd()}…` : cleaned
}

/** Run one prompt-cache-preserving objective explanation call on the session's active model route. */
export const explainPendingEffect = Effect.fnUntraced(function* (input: {
  readonly ctx: Context
  readonly store: ExplainContextStore
  readonly snapshot: GenerateOptions
  readonly pending: PendingReview
  readonly callContext: ExplainCallContext | null
  readonly locale: 'en' | 'zh'
  readonly timeoutMs: number
  readonly signal: AbortSignal
}): Effect.fn.Return<ExplainResponse, RouteRequestError> {
  const started = Date.now()

  const runAttempt = (retry: boolean) =>
    fromAbortablePromise(
      (effectiveSignal) => {
        const attemptController = new AbortController()
        const onAbort = () => attemptController.abort(effectiveSignal.reason)
        if (effectiveSignal.aborted) attemptController.abort(effectiveSignal.reason)
        else effectiveSignal.addEventListener('abort', onAbort, { once: true })

        const request = buildExplainRequest({
          snapshot: input.snapshot,
          pending: input.pending,
          callContext: input.callContext,
          locale: input.locale,
          retry,
        })
        const streamRequest: GenerateOptions = { ...request, signal: attemptController.signal }
        input.store.markOwnRequest(streamRequest)
        return collectPlainTextAttempt(input.ctx.llm.stream(streamRequest), () => attemptController.abort()).finally(
          () => {
            effectiveSignal.removeEventListener('abort', onAbort)
          },
        )
      },
      (cause, effectiveSignal) =>
        effectiveSignal.reason === PENDING_CALL_SETTLED || cause === PENDING_CALL_SETTLED
          ? new RouteRequestError({ status: 409, detail: 'Pending approval already settled' })
          : isTimeoutReason(cause, effectiveSignal)
            ? new RouteRequestError({ status: 504, detail: `explanation timed out after ${input.timeoutMs} ms` })
            : new RouteRequestError({
                status: 502,
                detail: cause instanceof Error ? cause.message : String(cause),
              }),
      { signal: input.signal, timeoutMs: input.timeoutMs },
    )

  let attempt = yield* runAttempt(false)
  if (input.signal.aborted && input.signal.reason === PENDING_CALL_SETTLED) {
    return yield* new RouteRequestError({ status: 409, detail: 'Pending approval already settled' })
  }
  if (attempt.kind === 'tool_call') {
    attempt = yield* runAttempt(true)
  }
  if (input.signal.aborted && input.signal.reason === PENDING_CALL_SETTLED) {
    return yield* new RouteRequestError({ status: 409, detail: 'Pending approval already settled' })
  }
  if (attempt.kind === 'tool_call') {
    return yield* new RouteRequestError({
      status: 502,
      detail: 'model attempted a tool call instead of returning a plain-text explanation',
    })
  }
  if (attempt.kind === 'error') {
    return yield* new RouteRequestError({ status: 502, detail: attempt.detail })
  }
  const explanation = normalizeExplanation(attempt.text)
  if (explanation === null) {
    return yield* new RouteRequestError({ status: 502, detail: 'model returned an empty explanation' })
  }
  return {
    ok: true,
    explanation,
    ms: Date.now() - started,
    usage: summarizeExplainUsage(attempt.usage),
  }
})

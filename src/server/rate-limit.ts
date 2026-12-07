import { Effect } from 'effect'
import { fromAbortablePromise, isTimeoutReason } from './effect-util.js'
import { DecisionsHttpError, DecisionsTransportError, ReviewTimeoutError } from './errors.js'

export const RATE_LIMIT_MAX_RETRIES = 2
export const RATE_LIMIT_BASE_DELAY_MS = 2_000
export const RATE_LIMIT_MIN_DELAY_MS = 250
export const RATE_LIMIT_MAX_DELAY_MS = 15_000
export const RATE_LIMIT_MIN_ATTEMPT_BUDGET_MS = 1_000
export const RATE_LIMIT_JITTER_RATIO = 0.15

const BODY_RETRY_PATTERN =
  /(?:retry|try again)\s+in\s+(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|sec(?:onds?)?|m|min(?:utes?)?)/i
const DURATION_PART_PATTERN = /(\d+(?:\.\d+)?)\s*(ms|h|m|s)/gi

export type RateLimitedFetchError = ReviewTimeoutError | DecisionsTransportError | DecisionsHttpError

export interface RateLimitGateOptions {
  readonly now?: () => number
  readonly random?: () => number
  readonly sleep?: (ms: number, signal: AbortSignal) => Promise<void>
  readonly maxRetries?: number
  readonly baseDelayMs?: number
  readonly minDelayMs?: number
  readonly maxDelayMs?: number
  readonly minAttemptBudgetMs?: number
}

export interface RateLimitGate {
  readonly now: () => number
  readonly random: () => number
  readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>
  readonly maxRetries: number
  readonly baseDelayMs: number
  readonly minDelayMs: number
  readonly maxDelayMs: number
  readonly minAttemptBudgetMs: number
  cooldownRemainingMs(profileId: string, currentNow?: number): number
  noteRateLimit(profileId: string, delayMs: number, currentNow?: number): number
  clear(profileId?: string): void
}

function clampMs(value: number, minMs: number, maxMs: number): number {
  return Math.min(maxMs, Math.max(minMs, Math.ceil(value)))
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason ?? new Error('aborted'))
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason ?? new Error('aborted'))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/** Parse Go-style OpenAI rate-limit reset durations such as "500ms", "2.5s", or "1m30s". */
export function parseDurationHeaderMs(raw: string | null): number | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  let totalMs = 0
  let consumed = ''
  for (const match of trimmed.matchAll(DURATION_PART_PATTERN)) {
    const amount = Number(match[1])
    if (!Number.isFinite(amount) || amount < 0) return null
    const unit = match[2].toLowerCase()
    if (unit === 'ms') totalMs += amount
    else if (unit === 's') totalMs += amount * 1_000
    else if (unit === 'm') totalMs += amount * 60_000
    else if (unit === 'h') totalMs += amount * 3_600_000
    consumed += match[0]
  }
  if (consumed.replace(/\s+/g, '') !== trimmed.replace(/\s+/g, '')) return null
  return totalMs > 0 ? totalMs : null
}

/** Parse standard Retry-After (delta-seconds or HTTP-date), OpenAI reset headers,
 * or provider body hints ("Please retry in 10s" / "Please try again in 2.5s"). */
export function parseRetryAfterMs(
  headers: Headers | null | undefined,
  body: string,
  attempt: number,
  now = Date.now(),
  bounds?: { baseDelayMs?: number; minDelayMs?: number; maxDelayMs?: number },
): number {
  const baseDelayMs = bounds?.baseDelayMs ?? RATE_LIMIT_BASE_DELAY_MS
  const minDelayMs = bounds?.minDelayMs ?? RATE_LIMIT_MIN_DELAY_MS
  const maxDelayMs = bounds?.maxDelayMs ?? RATE_LIMIT_MAX_DELAY_MS

  const retryAfter = headers?.get('retry-after')?.trim()
  if (retryAfter) {
    const numericSeconds = Number(retryAfter)
    if (Number.isFinite(numericSeconds) && numericSeconds >= 0) {
      return clampMs(numericSeconds * 1_000, minDelayMs, maxDelayMs)
    }
    const targetMs = Date.parse(retryAfter)
    if (Number.isFinite(targetMs)) {
      const deltaMs = targetMs - now
      if (deltaMs > 0) return clampMs(deltaMs, minDelayMs, maxDelayMs)
    }
  }

  const resetTokensMs = parseDurationHeaderMs(headers?.get('x-ratelimit-reset-tokens') ?? null)
  const resetRequestsMs = parseDurationHeaderMs(headers?.get('x-ratelimit-reset-requests') ?? null)
  const resetMs =
    resetTokensMs !== null && resetRequestsMs !== null
      ? Math.max(resetTokensMs, resetRequestsMs)
      : (resetTokensMs ?? resetRequestsMs)
  if (resetMs !== null && resetMs > 0) {
    return clampMs(resetMs, minDelayMs, maxDelayMs)
  }

  const bodyMatch = BODY_RETRY_PATTERN.exec(body)
  if (bodyMatch) {
    const amount = Number(bodyMatch[1])
    const unit = bodyMatch[2].toLowerCase()
    if (Number.isFinite(amount) && amount > 0) {
      const multiplier =
        unit.startsWith('ms') || unit.startsWith('millisecond') ? 1 : unit.startsWith('m') ? 60_000 : 1_000
      return clampMs(amount * multiplier, minDelayMs, maxDelayMs)
    }
  }

  return clampMs(baseDelayMs * 2 ** Math.max(0, attempt), minDelayMs, maxDelayMs)
}

/** Add positive-only jitter so retries never fire before the provider's retry window
 * and concurrent sessions stagger instead of colliding on the same millisecond. */
function staggerDelayMs(delayMs: number, random: () => number, minDelayMs: number, maxDelayMs: number): number {
  const factor = 1 + Math.max(0, Math.min(1, random())) * RATE_LIMIT_JITTER_RATIO
  return clampMs(delayMs * factor, minDelayMs, maxDelayMs)
}

/** Per-plugin shared rate-limit cooldown gate keyed by profile ID. Prevents concurrent
 * sessions and eager agent retries from piling onto an already rate-limited profile. */
export function createRateLimitGate(options?: RateLimitGateOptions): RateLimitGate {
  const now = options?.now ?? (() => Date.now())
  const random = options?.random ?? (() => Math.random())
  const sleep = options?.sleep ?? defaultSleep
  const maxRetries = options?.maxRetries ?? RATE_LIMIT_MAX_RETRIES
  const baseDelayMs = options?.baseDelayMs ?? RATE_LIMIT_BASE_DELAY_MS
  const minDelayMs = options?.minDelayMs ?? RATE_LIMIT_MIN_DELAY_MS
  const maxDelayMs = options?.maxDelayMs ?? RATE_LIMIT_MAX_DELAY_MS
  const minAttemptBudgetMs = options?.minAttemptBudgetMs ?? RATE_LIMIT_MIN_ATTEMPT_BUDGET_MS
  const cooldowns = new Map<string, number>()

  return {
    now,
    random,
    sleep,
    maxRetries,
    baseDelayMs,
    minDelayMs,
    maxDelayMs,
    minAttemptBudgetMs,
    cooldownRemainingMs(profileId, currentNow = now()) {
      const until = cooldowns.get(profileId)
      if (until === undefined) return 0
      const remaining = until - currentNow
      if (remaining <= 0) {
        cooldowns.delete(profileId)
        return 0
      }
      return remaining
    },
    noteRateLimit(profileId, delayMs, currentNow = now()) {
      const bounded = clampMs(delayMs, minDelayMs, maxDelayMs)
      const until = currentNow + bounded
      const prev = cooldowns.get(profileId) ?? 0
      const next = Math.max(prev, until)
      cooldowns.set(profileId, next)
      return next
    },
    clear(profileId) {
      if (profileId === undefined) cooldowns.clear()
      else cooldowns.delete(profileId)
    },
  }
}

export interface RateLimitedFetchInput {
  readonly profileId: string
  readonly provider?: string
  readonly url: string
  readonly headers: Record<string, string>
  readonly body: string
  readonly timeoutMs: number
  readonly signal?: AbortSignal
  readonly rateLimit?: RateLimitGate
}

/** Execute an external reviewer HTTP POST with bounded HTTP 429 retry and per-profile
 * cooldown gating, strictly constrained by `timeoutMs` and `signal`. */
export const fetchWithRateLimitRetryEffect = Effect.fnUntraced(function* (
  input: RateLimitedFetchInput,
): Effect.fn.Return<Response, RateLimitedFetchError> {
  const gate = input.rateLimit ?? createRateLimitGate()
  const deadline = gate.now() + input.timeoutMs
  const { signal, timeoutMs, provider } = input

  for (let attempt = 0; ; attempt += 1) {
    if (attempt > 0 && signal?.aborted) {
      return yield* new DecisionsTransportError({
        cause: signal.reason ?? new Error('aborted'),
        aborted: true,
      })
    }

    const cooldownMs = gate.cooldownRemainingMs(input.profileId)
    if (cooldownMs > 0) {
      const remainingBeforeCooldown = deadline - gate.now()
      if (remainingBeforeCooldown <= gate.minAttemptBudgetMs) {
        return yield* new ReviewTimeoutError({ timeoutMs })
      }
      const waitMs = Math.min(
        staggerDelayMs(cooldownMs, gate.random, gate.minDelayMs, gate.maxDelayMs),
        remainingBeforeCooldown,
      )
      yield* fromAbortablePromise(
        (effectiveSignal) => gate.sleep(waitMs, effectiveSignal),
        (cause, effectiveSignal) =>
          isTimeoutReason(cause, effectiveSignal)
            ? new ReviewTimeoutError({ timeoutMs, cause })
            : new DecisionsTransportError({ cause, aborted: signal?.aborted === true }),
        { signal, timeoutMs: remainingBeforeCooldown },
      )
    }

    const remainingMs = deadline - gate.now()
    if (remainingMs <= 0) {
      return yield* new ReviewTimeoutError({ timeoutMs })
    }

    const response = yield* fromAbortablePromise(
      (effectiveSignal) =>
        fetch(input.url, {
          method: 'POST',
          headers: input.headers,
          body: input.body,
          signal: effectiveSignal,
        }),
      (cause, effectiveSignal) =>
        isTimeoutReason(cause, effectiveSignal)
          ? new ReviewTimeoutError({ timeoutMs, cause })
          : new DecisionsTransportError({ cause, aborted: signal?.aborted === true }),
      { signal, timeoutMs: remainingMs },
    )

    if (response.ok) return response

    const httpStatus = response.status
    const text = yield* Effect.tryPromise({
      try: () => response.text(),
      catch: (cause) =>
        isTimeoutReason(cause)
          ? new ReviewTimeoutError({ timeoutMs, cause })
          : new DecisionsTransportError({ cause, aborted: signal?.aborted === true }),
    })

    if (httpStatus === 429) {
      const retryDelayMs = parseRetryAfterMs(response.headers, text, attempt, gate.now(), {
        baseDelayMs: gate.baseDelayMs,
        minDelayMs: gate.minDelayMs,
        maxDelayMs: gate.maxDelayMs,
      })
      gate.noteRateLimit(input.profileId, retryDelayMs)
      const waitMs = staggerDelayMs(retryDelayMs, gate.random, gate.minDelayMs, gate.maxDelayMs)
      const remainingAfterError = deadline - gate.now()
      if (attempt < gate.maxRetries && waitMs + gate.minAttemptBudgetMs <= remainingAfterError) {
        console.warn(
          `[decision-review] ${provider ?? 'decisions'} HTTP 429 for profile "${input.profileId}" (attempt ${attempt + 1}/${gate.maxRetries + 1}); retrying in ${waitMs}ms`,
        )
        yield* fromAbortablePromise(
          (effectiveSignal) => gate.sleep(waitMs, effectiveSignal),
          (cause, effectiveSignal) =>
            isTimeoutReason(cause, effectiveSignal)
              ? new ReviewTimeoutError({ timeoutMs, cause })
              : new DecisionsTransportError({ cause, aborted: signal?.aborted === true }),
          { signal, timeoutMs: remainingAfterError },
        )
        continue
      }
    }

    return yield* new DecisionsHttpError({
      status: httpStatus,
      body: text.slice(0, 300),
      ...(provider === undefined ? {} : { provider }),
    })
  }
})

import fs from 'node:fs'
import type { ApprovalOutcome } from '@deepseek-ai/dsh-user-approval'
import type {
  ProfileProtocol,
  ReviewDecision,
  ReviewEngine,
  ReviewLatencyStats,
  ReviewStats,
  ReviewUsageStats,
} from '../shared/contracts.js'
import { isRecord } from './json.js'

export type ReviewRoute = 'allow' | 'ask' | 'final' | 'fail'

export type TrailEntry =
  | { event: 'decisions-cache-diagnostic'; session: string; callId: string; diagnostic: unknown }
  | {
      event: 'review'
      session: string
      route: ReviewRoute
      engine?: ReviewEngine
      profileId?: string
      profileName?: string | null
      protocol?: ProfileProtocol | null
      tool?: string
      callId?: string
      ms?: number
      decision?: ReviewDecision
      answers?: unknown
      usage?: unknown
      downstream?: string
      error?: string
    }
  | {
      event: 'approval'
      session: string
      tool?: string
      callId?: string
      outcome: ApprovalOutcome
    }

type UsageBucket = Omit<ReviewUsageStats, 'cacheHitRate'>
type SessionBucket = Omit<ReviewStats, 'passRate' | 'usage' | 'latency'> & {
  usage: UsageBucket
  latencies: number[]
}

const LOG_FILE = 'decision-review.log.jsonl'
const LOG_ROTATE_BYTES = 8 * 1024 * 1024

function newSessionBucket(): SessionBucket {
  return {
    reviewed: 0,
    autoAllowed: 0,
    asked: 0,
    finalDenied: 0,
    failed: 0,
    approvals: { asked: 0, allowed: 0, rejected: 0, cancelled: 0, unavailable: 0 },
    usage: { calls: 0, inputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0, outputTokens: 0 },
    latencies: [],
  }
}

function isSettingsInvalidReview(entry: Record<string, unknown>): boolean {
  return isRecord(entry.decision) && isRecord(entry.decision.why) && entry.decision.why.code === 'settings_invalid'
}

function summarizeLatency(samples: readonly number[]): ReviewLatencyStats | null {
  const calls = samples.length
  if (calls === 0) return null
  let sum = 0
  for (const ms of samples) sum += ms
  const sorted = [...samples].sort((a, b) => a - b)
  const p95Index = Math.min(calls - 1, Math.ceil(calls * 0.95) - 1)
  return {
    calls,
    totalMs: Math.round(sum),
    avgMs: Math.round(sum / calls),
    p95Ms: Math.round(sorted[p95Index]),
    lastMs: Math.round(samples[calls - 1]),
  }
}

function nonNegNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

/** Normalize per-review token accounting from OpenAI Decisions / Responses
 * (`input_tokens`, `output_tokens`, `input_tokens_details`), Google Decisions
 * (`total_input_tokens`, `total_output_tokens`), or DSH `TokenUsage`
 * (`inputTokens`, `cacheReadTokens`, `cacheWriteTokens`). */
function parseReviewUsage(raw: unknown): Omit<UsageBucket, 'calls'> | null {
  if (!isRecord(raw)) return null
  const decisionsInput = nonNegNumber(raw.input_tokens)
  const decisionsOutput = nonNegNumber(raw.output_tokens)
  if (decisionsInput !== null || decisionsOutput !== null) {
    const details = decisionsInput !== null && isRecord(raw.input_tokens_details) ? raw.input_tokens_details : null
    return {
      inputTokens: decisionsInput ?? 0,
      cachedTokens: details ? (nonNegNumber(details.cached_tokens) ?? 0) : 0,
      cacheWriteTokens: details ? (nonNegNumber(details.cache_write_tokens) ?? 0) : 0,
      outputTokens: decisionsOutput ?? 0,
    }
  }
  const googleInput = nonNegNumber(raw.total_input_tokens)
  const googleOutput = nonNegNumber(raw.total_output_tokens)
  if (googleInput !== null || googleOutput !== null) {
    return {
      inputTokens: googleInput ?? 0,
      cachedTokens: 0,
      cacheWriteTokens: 0,
      outputTokens: googleOutput ?? 0,
    }
  }
  const sessionInput = nonNegNumber(raw.inputTokens)
  const sessionOutput = nonNegNumber(raw.outputTokens)
  if (sessionInput !== null || sessionOutput !== null) {
    const cachedTokens = sessionInput !== null ? (nonNegNumber(raw.cacheReadTokens) ?? 0) : 0
    const cacheWriteTokens = sessionInput !== null ? (nonNegNumber(raw.cacheWriteTokens) ?? 0) : 0
    return {
      inputTokens: (sessionInput ?? 0) + cachedTokens + cacheWriteTokens,
      cachedTokens,
      cacheWriteTokens,
      outputTokens: sessionOutput ?? 0,
    }
  }
  return null
}

/** Profile-local JSONL trail of review and approval records, plus the
 * per-session fold served to the composer dock chip.
 *
 * record() appends one line; the file rotates at 8 MB keeping one predecessor,
 * and telemetry must never break or delay a review. stats() folds the
 * predecessor and the live file (so a rotation does not zero the counts of
 * sessions whose records sit in the predecessor), cached by both files'
 * identity so dock polling stays cheap. passRate is the reviewer's own
 * auto-pass share over reviewed calls — asks, final denials, and reviewer
 * failures count against it, while the human's allowed-once answers never do.
 * Session ids normalize to bare uuids: clients pass `session-<uuid>`, trails
 * store the bare form. */
export function createReviewTrail(profileDirectory: string) {
  const path = `${profileDirectory}/${LOG_FILE}`
  const predecessor = `${path}.1`
  let cache = { signature: '', fold: new Map<string, SessionBucket>() }

  function record(entry: TrailEntry): void {
    try {
      if (fs.existsSync(path) && fs.statSync(path).size > LOG_ROTATE_BYTES) fs.renameSync(path, predecessor)
      fs.appendFileSync(path, `${JSON.stringify({ time: new Date().toISOString(), ...entry })}\n`, { mode: 0o600 })
    } catch {
      /* telemetry is best-effort */
    }
  }

  function fileSignature(file: string): string {
    try {
      const stat = fs.statSync(file)
      return `${stat.mtimeMs}:${stat.size}`
    } catch {
      return 'absent'
    }
  }

  function foldFile(file: string, fold: Map<string, SessionBucket>): void {
    let text
    try {
      text = fs.readFileSync(file, 'utf8')
    } catch {
      return
    }
    for (const line of text.split('\n')) {
      if (!line) continue
      let entry: unknown
      try {
        entry = JSON.parse(line)
      } catch {
        continue // a torn tail line from a crash must not break the fold
      }
      if (!isRecord(entry) || typeof entry.session !== 'string' || entry.event === 'decisions-cache-diagnostic')
        continue
      const key = entry.session.replace(/^session-/, '')
      const bucket = fold.get(key) ?? newSessionBucket()
      if (entry.event === 'review') {
        bucket.reviewed += 1
        if (entry.route === 'allow') bucket.autoAllowed += 1
        else if (entry.route === 'ask') bucket.asked += 1
        else if (entry.route === 'final') bucket.finalDenied += 1
        else if (entry.route === 'fail') bucket.failed += 1
        const usage = parseReviewUsage(entry.usage)
        if (usage !== null) {
          bucket.usage.calls += 1
          bucket.usage.inputTokens += usage.inputTokens
          bucket.usage.cachedTokens += usage.cachedTokens
          bucket.usage.cacheWriteTokens += usage.cacheWriteTokens
          bucket.usage.outputTokens += usage.outputTokens
        }
        const ms = nonNegNumber(entry.ms)
        if (ms !== null && entry.route !== 'fail' && !isSettingsInvalidReview(entry)) {
          bucket.latencies.push(ms)
        }
      } else if (entry.event === 'approval') {
        bucket.approvals.asked += 1
        if (entry.outcome === 'allowed-once') bucket.approvals.allowed += 1
        else if (entry.outcome === 'rejected') bucket.approvals.rejected += 1
        else if (entry.outcome === 'cancelled') bucket.approvals.cancelled += 1
        else bucket.approvals.unavailable += 1
      } else continue
      fold.set(key, bucket)
    }
  }

  function stats(rawSessionId: string): ReviewStats {
    const sessionId = String(rawSessionId).replace(/^session-/, '')
    const signature = `${fileSignature(predecessor)}|${fileSignature(path)}`
    if (signature !== cache.signature) {
      const fold = new Map<string, SessionBucket>()
      foldFile(predecessor, fold)
      foldFile(path, fold)
      cache = { signature, fold }
    }
    const bucket = cache.fold.get(sessionId) ?? newSessionBucket()
    const passRate = bucket.reviewed > 0 ? Math.round((100 * bucket.autoAllowed) / bucket.reviewed) : null
    const usage: ReviewUsageStats | null =
      bucket.usage.calls > 0
        ? {
            ...bucket.usage,
            cacheHitRate:
              bucket.usage.inputTokens > 0
                ? Math.min(100, Math.round((100 * bucket.usage.cachedTokens) / bucket.usage.inputTokens))
                : null,
          }
        : null
    return {
      reviewed: bucket.reviewed,
      autoAllowed: bucket.autoAllowed,
      asked: bucket.asked,
      finalDenied: bucket.finalDenied,
      failed: bucket.failed,
      approvals: { ...bucket.approvals },
      passRate,
      usage,
      latency: summarizeLatency(bucket.latencies),
    }
  }

  return { record, stats }
}

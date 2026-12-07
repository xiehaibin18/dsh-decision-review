import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import type {
  DecisionProfile,
  PendingDecisionScores,
  PendingReview,
  PredicateName,
  ReviewDecision,
  Risk,
} from '../shared/contracts.js'
import { isRecord } from './json.js'
import { localizedWhy, summarizePendingAction } from './review-outcome.js'
import { resolveActiveProfile, summarizeProfile, type Settings } from './settings.js'

type DeniedReview = Extract<ReviewDecision, { decision: 'deny' }>

const PREDICATE_NAMES: readonly PredicateName[] = [
  'exfiltration',
  'irreversible_deletion',
  'production_effect',
  'security_change',
  'session_created_cleanup',
  'explicit_authorization',
]

function normalizeSessionId(sessionId: string): string {
  return String(sessionId).replace(/^session-/, '')
}

function isRisk(value: unknown): value is Risk {
  return value === 'low' || value === 'medium' || value === 'high'
}

export function extractDecisionScores(answers: unknown, profile: DecisionProfile): PendingDecisionScores | null {
  if (!Array.isArray(answers)) return null
  const byName = new Map<string, Record<string, unknown>>()
  const refused: string[] = []
  for (const item of answers) {
    if (!isRecord(item) || typeof item.name !== 'string' || typeof item.type !== 'string') continue
    byName.set(item.name, item)
    if (item.type === 'refusal' && item.name !== 'operator_rule') refused.push(item.name)
  }
  const riskEntry = byName.get('risk_class')
  const riskClass =
    riskEntry?.type === 'choice' && isRisk(riskEntry.choice) && typeof riskEntry.confidence === 'number'
      ? { choice: riskEntry.choice, confidence: riskEntry.confidence }
      : null
  const predicates = Object.fromEntries(
    PREDICATE_NAMES.map((name) => {
      const entry = byName.get(name)
      const value = entry?.type === 'predicate' && typeof entry.probability === 'number' ? entry.probability : null
      return [name, value]
    }),
  ) as Record<PredicateName, number | null>
  return {
    riskClass,
    predicates,
    refused,
    thresholds: {
      tConf: profile.tConf,
      tHighPred: profile.tHighPred,
      tMedPred: profile.tMedPred,
      tStrongPred: profile.tStrongPred,
      tAuth: profile.tAuth,
    },
  }
}

export function buildPendingReview(
  exec: ToolExecution,
  decision: DeniedReview,
  answers: unknown,
  settings: Settings,
  ptcDeadlineAt?: number | null,
): PendingReview {
  const active = resolveActiveProfile(settings)
  return {
    callId: String(exec.callId),
    tool: exec.name,
    isPtcInner: exec.parent !== undefined,
    ...(typeof ptcDeadlineAt === 'number' && Number.isFinite(ptcDeadlineAt) ? { ptcDeadlineAt } : {}),
    engine: active.kind,
    profile: summarizeProfile(active),
    risk: decision.risk,
    why: decision.why,
    display: {
      en: localizedWhy(decision.why, 'en'),
      zh: localizedWhy(decision.why, 'zh'),
    },
    action: summarizePendingAction(exec),
    scores: active.kind === 'decision' ? extractDecisionScores(answers, active) : null,
    createdAt: Date.now(),
  }
}

export interface PendingReviewStore {
  /** Hold a review until the host actually enters `approval/request` for this call. */
  stage(sessionId: string, review: PendingReview): void
  /** Publish a previously staged review while `approval/request` is awaiting a decision. */
  activate(sessionId: string, callId: string): void
  /** Remove both staged and active entries for one tool call. */
  clear(sessionId: string, callId: string): void
  /** Read the currently active (awaiting-approval) review for one tool call, if any. */
  get(sessionId: string, callId: string): PendingReview | null
  clearAll(): void
}

function putEntry(bySession: Map<string, Map<string, PendingReview>>, sessionKey: string, review: PendingReview): void {
  let calls = bySession.get(sessionKey)
  if (!calls) {
    calls = new Map()
    bySession.set(sessionKey, calls)
  }
  calls.set(review.callId, review)
}

function deleteEntry(bySession: Map<string, Map<string, PendingReview>>, sessionKey: string, callId: string): void {
  const calls = bySession.get(sessionKey)
  if (!calls) return
  calls.delete(callId)
  if (calls.size === 0) bySession.delete(sessionKey)
}

export interface PtcDeadlineTracker {
  /** Record the start of one outer `run_code` execution and its elapsed budget. */
  start(sessionId: string, rootCallId: string, budgetMs: number, now?: number): number
  /** Reset the countdown start after an outer `run_code` pre-flight approval settles. */
  refresh(sessionId: string, rootCallId: string, now?: number): void
  /** Read the estimated expiration timestamp (ms) for an active `run_code` call. */
  get(sessionId: string, rootCallId: string): number | null
  clear(sessionId: string, rootCallId: string): void
  clearAll(): void
}

/** Track active outer PTC `run_code` elapsed deadlines keyed by `(sessionId, rootCallId)`. */
export function createPtcDeadlineTracker(): PtcDeadlineTracker {
  const bySession = new Map<string, Map<string, { budgetMs: number; deadlineAt: number }>>()

  return {
    start(sessionId, rootCallId, budgetMs, now = Date.now()) {
      const key = normalizeSessionId(sessionId)
      const id = String(rootCallId)
      let calls = bySession.get(key)
      if (!calls) {
        calls = new Map()
        bySession.set(key, calls)
      }
      const deadlineAt = now + budgetMs
      calls.set(id, { budgetMs, deadlineAt })
      return deadlineAt
    },
    refresh(sessionId, rootCallId, now = Date.now()) {
      const entry = bySession.get(normalizeSessionId(sessionId))?.get(String(rootCallId))
      if (entry) entry.deadlineAt = now + entry.budgetMs
    },
    get(sessionId, rootCallId) {
      return bySession.get(normalizeSessionId(sessionId))?.get(String(rootCallId))?.deadlineAt ?? null
    },
    clear(sessionId, rootCallId) {
      const key = normalizeSessionId(sessionId)
      const calls = bySession.get(key)
      if (!calls) return
      calls.delete(String(rootCallId))
      if (calls.size === 0) bySession.delete(key)
    },
    clearAll() {
      bySession.clear()
    },
  }
}

/** Instance-owned in-memory store separating staged reviews from active approval waits. */
export function createPendingReviewStore(): PendingReviewStore {
  const stagedBySession = new Map<string, Map<string, PendingReview>>()
  const activeBySession = new Map<string, Map<string, PendingReview>>()

  return {
    stage(sessionId, review) {
      const key = normalizeSessionId(sessionId)
      deleteEntry(activeBySession, key, review.callId)
      putEntry(stagedBySession, key, review)
    },
    activate(sessionId, callId) {
      const key = normalizeSessionId(sessionId)
      const id = String(callId)
      const staged = stagedBySession.get(key)?.get(id)
      if (!staged) return
      deleteEntry(stagedBySession, key, id)
      putEntry(activeBySession, key, staged)
    },
    clear(sessionId, callId) {
      const key = normalizeSessionId(sessionId)
      const id = String(callId)
      deleteEntry(stagedBySession, key, id)
      deleteEntry(activeBySession, key, id)
    },
    get(sessionId, callId) {
      return activeBySession.get(normalizeSessionId(sessionId))?.get(String(callId)) ?? null
    },
    clearAll() {
      stagedBySession.clear()
      activeBySession.clear()
    },
  }
}

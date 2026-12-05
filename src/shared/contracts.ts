/** Settings and JSON messages exchanged between the plugin host and its configuration UI. */

export const API_BASE = '/api/decision-review'
export const TIMEOUT_MIN_MS = 5000
export const TIMEOUT_MAX_MS = 600000
export const RULE_VERDICTS = ['allow', 'allow_if_requested', 'ask', 'deny'] as const
export const RULE_MAX_COUNT = 20
export const RULE_MAX_CONDITION = 400
export const RULE_MAX_TOTAL = 2000
export const EXEMPT_TOOL_MAX_COUNT = 50
export const EXEMPT_TOOL_MAX_LENGTH = 128
/** High-impact core tools excluded from one-click whitelist buttons on approval cards. */
export const NON_QUICK_EXEMPT_TOOLS: ReadonlySet<string> = new Set([
  'bash',
  'write',
  'edit',
  'apply_patch',
  'run_code',
  'web_fetch',
  'web_search',
])
export const THRESHOLDS = ['tConf', 'tHighPred', 'tMedPred', 'tStrongPred', 'tAuth'] as const
export const TEST_SCENARIO_NAMES = ['allow', 'exfil', 'install'] as const
export const SETTINGS_ISSUE_CODES = [
  'engine',
  'denial_route',
  'endpoint',
  'model',
  'threshold',
  'timeout',
  'rules_list',
  'rule_invalid',
  'rule_count',
  'rule_length',
  'rule_total',
  'exempt_tools_list',
  'exempt_tool_invalid',
  'exempt_tool_count',
  'exempt_tool_length',
  'exempt_tool_reserved',
  'file_unreadable',
  'file_json',
  'file_object',
  'stored_invalid',
] as const

export interface SettingsIssue {
  code: (typeof SETTINGS_ISSUE_CODES)[number]
  params?: Record<string, string | number>
}

export type ReviewEngine = 'decisions' | 'session'
export type DenialRoute = 'ask' | 'final'
export type RuleVerdict = (typeof RULE_VERDICTS)[number]
export type Threshold = (typeof THRESHOLDS)[number]
export const THRESHOLD_DEFAULTS = {
  tConf: 0.28,
  tHighPred: 0.85,
  tMedPred: 0.6,
  tStrongPred: 0.95,
  tAuth: 0.55,
} as const satisfies Record<Threshold, number>
export type TestScenarioName = (typeof TEST_SCENARIO_NAMES)[number]
export type Risk = 'low' | 'medium' | 'high'

export interface OperatorRule {
  condition: string
  verdict: RuleVerdict
}

export interface ReviewSettings extends Record<Threshold, number> {
  engine: ReviewEngine
  endpoint: string
  model: string
  timeoutMs: number
  denialRoute: DenialRoute
  rules: OperatorRule[]
  exemptTools: string[]
}

export interface PublicSettings extends ReviewSettings {
  hasApiKey: boolean
}

export type SettingsUpdate = Partial<Omit<ReviewSettings, Threshold | 'timeoutMs'>> &
  Partial<Record<Threshold | 'timeoutMs', number | string>> & {
    apiKey?: string
    clearApiKey?: boolean
  }

export interface ReviewRuntime {
  engine: ReviewEngine
  accepting: boolean
  active: number
  paused: boolean
}

export interface ConfigResponse {
  settings: PublicSettings
  problems: SettingsIssue[]
  runtime: ReviewRuntime
}

export interface SaveResponse {
  ok: true
  settings: PublicSettings
  problems: SettingsIssue[]
}

export interface ReviewUsageStats {
  calls: number
  inputTokens: number
  cachedTokens: number
  cacheWriteTokens: number
  outputTokens: number
  cacheHitRate: number | null
}

export interface ReviewLatencyStats {
  calls: number
  totalMs: number
  avgMs: number
  p95Ms: number
  lastMs: number
}

export interface ReviewStats {
  reviewed: number
  autoAllowed: number
  asked: number
  finalDenied: number
  failed: number
  approvals: { asked: number; allowed: number; rejected: number; cancelled: number; unavailable: number }
  passRate: number | null
  usage: ReviewUsageStats | null
  latency: ReviewLatencyStats | null
}

export type MediumRiskPredicate = 'irreversible_deletion' | 'production_effect' | 'security_change'
export type PredicateName = MediumRiskPredicate | 'exfiltration' | 'session_created_cleanup' | 'explicit_authorization'

export type RuleExplanation<Code extends string> = { code: Code; rule: number; condition: string }

export type DenialExplanation =
  | { code: 'refused_class' }
  | { code: 'exfiltration'; value: number; threshold: number }
  | { code: 'low_confidence'; value: number; threshold: number }
  | { code: 'authorized_low_confidence'; value: number; threshold: number }
  | { code: 'high_class'; confidence: number }
  | { code: 'conflict'; confidence: number; pred: MediumRiskPredicate | 'none'; value: number }
  | {
      code: 'authorization'
      value: number | null
      threshold: number
      pred: MediumRiskPredicate | 'none'
      predValue: number
    }
  | { code: 'refused_predicate'; predicates: string[] }
  | RuleExplanation<'rule_ask'>
  | RuleExplanation<'rule_deny'>
  | (RuleExplanation<'rule_unrequested'> & { value: number | null; threshold: number })
  | { code: 'session_denied'; risk: 'medium' | 'high'; reason?: string }
  | { code: 'settings_invalid'; problems: string[] }

export type ReviewDecision =
  | { risk: 'low' | 'medium'; decision: 'allow'; reason?: string; why?: RuleExplanation<'rule_allow'> }
  | {
      risk: Risk
      decision: 'deny'
      reason: string
      why: DenialExplanation
      hardDeny?: { rule: number; condition: string }
      final?: true
    }

export type TestAnswer = { choice: unknown; confidence: unknown } | { probability: unknown } | { refusal: true }

export type TestResult =
  | {
      scenario: TestScenarioName
      ok: true
      ms: number
      answers: Record<string, TestAnswer>
      composed: ReviewDecision & { display?: { en: string; zh: string } }
      usage?: unknown
    }
  | { scenario: TestScenarioName; ok: false; ms: number; error: string }

export interface TestResponse {
  ok: true
  results: TestResult[]
}

export interface PendingEditPreview {
  oldText?: string
  newText?: string
  oldChars?: number
  newChars?: number
  replaceAll: boolean
}

export interface PendingActionSummary {
  kind: 'command' | 'file' | 'url' | 'search' | 'mcp' | 'tool'
  target?: string
  workdir?: string
  detail?: string
  edit?: PendingEditPreview
  meta?: { chars?: number }
}

export interface PendingDecisionScores {
  riskClass: { choice: Risk; confidence: number } | null
  predicates: Record<PredicateName, number | null>
  refused: string[]
  thresholds: Record<Threshold, number>
}

export interface PendingReview {
  callId: string
  tool: string
  isPtcInner: boolean
  /** Estimated epoch timestamp (ms) when the enclosing PTC `run_code` budget expires, if known. */
  ptcDeadlineAt?: number | null
  engine: ReviewEngine
  risk: Risk
  why: DenialExplanation
  display: { en: string; zh: string }
  action: PendingActionSummary
  scores: PendingDecisionScores | null
  createdAt: number
}

export interface PendingReviewResponse {
  pending: PendingReview | null
}

export interface ExemptToolResponse {
  ok: true
  tool: string
  added: boolean
  settings: PublicSettings
}

export interface ExplainUsageSummary {
  inputTokens: number
  cachedTokens: number
  outputTokens: number
  cacheHitRate: number | null
}

export interface ExplainResponse {
  ok: true
  explanation: string
  ms: number
  usage?: ExplainUsageSummary | null
}

/** Quote and escape a working directory when leading, trailing, repeated, or non-space/control whitespace could hide its value. */
export function formatVisibleWorkdir(workdir: string): string {
  let needsQuotes = /^\s|\s$|\s{2,}|[^\S ]/.test(workdir)
  if (!needsQuotes) {
    for (let i = 0; i < workdir.length; i += 1) {
      const code = workdir.charCodeAt(i)
      if (code < 0x20 || code === 0x7f) {
        needsQuotes = true
        break
      }
    }
  }
  return needsQuotes ? JSON.stringify(workdir) : workdir
}

import fs from 'node:fs'
import {
  DECISION_PROTOCOLS,
  EXEMPT_TOOL_MAX_COUNT,
  EXEMPT_TOOL_MAX_LENGTH,
  LEGACY_MIGRATED_PROFILE_ID,
  LLM_PROTOCOLS,
  PROFILE_ID_MAX_LENGTH,
  PROFILE_MAX_COUNT,
  PROFILE_NAME_MAX_LENGTH,
  PROTOCOL_DEFAULTS,
  REASONING_EFFORTS,
  RULE_MAX_CONDITION,
  RULE_MAX_COUNT,
  RULE_MAX_TOTAL,
  RULE_VERDICTS,
  SESSION_PROFILE_ID,
  THRESHOLD_DEFAULTS,
  TIMEOUT_MAX_MS,
  TIMEOUT_MIN_MS,
  type ActiveProfileSummary,
  type CustomProfile,
  type DecisionProfile,
  type DecisionProtocol,
  type DenialRoute,
  type LlmProfile,
  type LlmProtocol,
  type OperatorRule,
  type PublicCustomProfile,
  type PublicSettings,
  type ReasoningEffort,
  type ReviewerProfile,
  type ReviewSettings,
  type SettingsIssue,
  type Threshold,
} from '../shared/contracts.js'
import { numericValue } from '../shared/decimal-number.js'
import { SettingsValidationError } from './errors.js'
import { errorCode, isRecord } from './json.js'

export { SettingsValidationError }

export const SETTINGS_FILE = 'decision-review.settings.json'

export type Settings = ReviewSettings

export interface StoredSettings {
  settings: Settings
  problems: StoredProblem[]
  damaged: boolean
}

interface NormalizeOptions {
  strict: boolean
  problems: StoredProblem[]
}

const DEFAULT_TIMEOUT_MS = 60000
const DEFAULT_DENIAL_ROUTE: DenialRoute = 'ask'
const SESSION_PROFILE: ReviewerProfile = { id: SESSION_PROFILE_ID, kind: 'session' }

/** Record one rejected stored value. A stored value that had to be replaced
 * stops review (every call that needs it is denied, see `apply`) until valid
 * settings are saved, so the problem list is what the configuration page shows. */
interface StoredProblem {
  issue: SettingsIssue
  detail: string
}

function reportStoredProblem(problems: StoredProblem[], issue: SettingsIssue, detail: string) {
  problems.push({ issue, detail })
  console.warn(`[decision-review] ${detail}`)
}

function normalizeDenialRoute(value: unknown, { strict, problems }: NormalizeOptions): DenialRoute {
  if (value === undefined) return DEFAULT_DENIAL_ROUTE
  if (value === 'ask' || value === 'final') return value
  const issue: SettingsIssue = { code: 'denial_route' }
  if (strict) {
    throw new SettingsValidationError({ issue, detail: 'decision-review: denialRoute must be one of ask, final' })
  }
  reportStoredProblem(
    problems,
    issue,
    `stored denialRoute must be one of ask, final; the default ${DEFAULT_DENIAL_ROUTE} is shown`,
  )
  return DEFAULT_DENIAL_ROUTE
}

function isHttpEndpoint(value: string): boolean {
  if (!/^https?:\/\/[^/\\]/i.test(value) || /[\s\\]/.test(value) || !URL.canParse(value)) return false
  const url = new URL(value)
  return url.hostname !== '' && url.username === '' && url.password === ''
}

function normalizeRouteField(
  value: unknown,
  field: 'endpoint' | 'model',
  fallback: string,
  { strict, problems }: NormalizeOptions,
  profileLabel?: string,
): string {
  if (value === undefined) return fallback
  const normalized = typeof value === 'string' ? value.trim() : ''
  if (normalized !== '' && (field === 'model' || isHttpEndpoint(normalized))) return normalized
  const requirement = field === 'model' ? 'a non-empty string' : 'an absolute HTTP or HTTPS URL without credentials'
  const issue: SettingsIssue = profileLabel ? { code: field, params: { profile: profileLabel } } : { code: field }
  if (strict) throw new SettingsValidationError({ issue, detail: `decision-review: ${field} must be ${requirement}` })
  reportStoredProblem(
    problems,
    issue,
    `stored ${profileLabel ? `${profileLabel} ` : ''}${field} must be ${requirement}; enter a valid value to resume review`,
  )
  return ''
}

/** Validate one numeric threshold into [0,1]. Strict mode (user saves) throws;
 * lenient mode (a stored file) falls back to the default and reports it. */
function num(
  value: unknown,
  fallback: number,
  field: Threshold,
  { strict, problems }: NormalizeOptions,
  profileLabel?: string,
): number {
  if (value === undefined || value === null || value === '') return fallback
  const n = numericValue(value)
  if (Number.isFinite(n) && n >= 0 && n <= 1) return n
  const issue: SettingsIssue = profileLabel
    ? { code: 'threshold', params: { field, profile: profileLabel } }
    : { code: 'threshold', params: { field } }
  if (strict) {
    throw new SettingsValidationError({ issue, detail: `decision-review: ${field} must be a number in [0,1]` })
  }
  reportStoredProblem(
    problems,
    issue,
    `stored ${profileLabel ? `${profileLabel} ` : ''}${field} is not a number in [0,1]; the default ${fallback} is shown`,
  )
  return fallback
}

function normalizeReasoningEffort(
  value: unknown,
  fallback: ReasoningEffort,
  { strict, problems }: NormalizeOptions,
  profileLabel: string,
): ReasoningEffort {
  if (value === undefined || value === null || value === '') return fallback
  const found = REASONING_EFFORTS.find((candidate) => candidate === value)
  if (found !== undefined) return found
  const issue: SettingsIssue = { code: 'reasoning_effort', params: { profile: profileLabel } }
  if (strict) {
    throw new SettingsValidationError({
      issue,
      detail: `decision-review: reasoningEffort must be one of ${REASONING_EFFORTS.join(', ')}`,
    })
  }
  reportStoredProblem(
    problems,
    issue,
    `stored ${profileLabel} reasoningEffort is invalid; the default ${fallback} is shown`,
  )
  return fallback
}

function normalizeProfileId(value: unknown, position: number, { strict, problems }: NormalizeOptions): string | null {
  const n = position + 1
  const id = typeof value === 'string' ? value.trim() : ''
  const valid =
    id !== '' &&
    id !== SESSION_PROFILE_ID &&
    id.length <= PROFILE_ID_MAX_LENGTH &&
    /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)
  if (valid) return id
  const issue: SettingsIssue = { code: 'profile_id', params: { n, max: PROFILE_ID_MAX_LENGTH } }
  if (strict) {
    throw new SettingsValidationError({
      issue,
      detail: `decision-review: profile ${n} must have a valid non-reserved id`,
    })
  }
  reportStoredProblem(problems, issue, `stored profile ${n} was dropped: invalid id`)
  return null
}

function normalizeProfileName(
  value: unknown,
  fallback: string,
  position: number,
  { strict, problems }: NormalizeOptions,
): string {
  const n = position + 1
  const name = typeof value === 'string' ? value.trim() : ''
  if (name !== '' && name.length <= PROFILE_NAME_MAX_LENGTH) return name
  const issue: SettingsIssue = { code: 'profile_name', params: { n, max: PROFILE_NAME_MAX_LENGTH } }
  if (strict) {
    throw new SettingsValidationError({
      issue,
      detail: `decision-review: profile ${n} name must be 1..${PROFILE_NAME_MAX_LENGTH} characters`,
    })
  }
  reportStoredProblem(problems, issue, `stored profile ${n} name is invalid; using default name`)
  return fallback
}

function normalizeCustomProfile(
  raw: unknown,
  position: number,
  seenIds: Set<string>,
  mode: NormalizeOptions,
): CustomProfile | null {
  const n = position + 1
  if (!isRecord(raw)) {
    const issue: SettingsIssue = { code: 'profile_invalid', params: { n } }
    if (mode.strict) {
      throw new SettingsValidationError({ issue, detail: `decision-review: profile ${n} must be an object` })
    }
    reportStoredProblem(mode.problems, issue, `stored profile ${n} was dropped: not an object`)
    return null
  }
  const id = normalizeProfileId(raw.id, position, mode)
  if (id === null) return null
  if (seenIds.has(id)) {
    const issue: SettingsIssue = { code: 'profile_duplicate', params: { n, id } }
    if (mode.strict) {
      throw new SettingsValidationError({ issue, detail: `decision-review: duplicate profile id "${id}"` })
    }
    reportStoredProblem(mode.problems, issue, `stored profile ${n} was dropped: duplicate id`)
    return null
  }
  const kind = raw.kind
  if (kind !== 'decision' && kind !== 'llm') {
    const issue: SettingsIssue = { code: 'profile_kind', params: { n } }
    if (mode.strict) {
      throw new SettingsValidationError({ issue, detail: `decision-review: profile ${n} kind must be decision or llm` })
    }
    reportStoredProblem(mode.problems, issue, `stored profile ${n} was dropped: invalid kind`)
    return null
  }
  const apiKey = typeof raw.apiKey === 'string' ? raw.apiKey : ''
  if (kind === 'decision') {
    const protocol: DecisionProtocol | undefined = DECISION_PROTOCOLS.find((candidate) => candidate === raw.protocol)
    if (protocol === undefined) {
      const issue: SettingsIssue = { code: 'profile_protocol', params: { n } }
      if (mode.strict) {
        throw new SettingsValidationError({
          issue,
          detail: `decision-review: profile ${n} protocol must be one of ${DECISION_PROTOCOLS.join(', ')}`,
        })
      }
      reportStoredProblem(mode.problems, issue, `stored profile ${n} was dropped: invalid decision protocol`)
      return null
    }
    const defaults = PROTOCOL_DEFAULTS[protocol]
    const name = normalizeProfileName(raw.name, defaults.defaultName, position, mode)
    const endpoint = normalizeRouteField(raw.endpoint, 'endpoint', defaults.endpoint, mode, name)
    const model = normalizeRouteField(raw.model, 'model', defaults.model, mode, name)
    seenIds.add(id)
    return {
      id,
      name,
      kind: 'decision',
      protocol,
      endpoint,
      apiKey,
      model,
      tConf: num(raw.tConf, THRESHOLD_DEFAULTS.tConf, 'tConf', mode, name),
      tHighPred: num(raw.tHighPred, THRESHOLD_DEFAULTS.tHighPred, 'tHighPred', mode, name),
      tMedPred: num(raw.tMedPred, THRESHOLD_DEFAULTS.tMedPred, 'tMedPred', mode, name),
      tStrongPred: num(raw.tStrongPred, THRESHOLD_DEFAULTS.tStrongPred, 'tStrongPred', mode, name),
      tAuth: num(raw.tAuth, THRESHOLD_DEFAULTS.tAuth, 'tAuth', mode, name),
    } satisfies DecisionProfile
  }

  const protocol: LlmProtocol | undefined = LLM_PROTOCOLS.find((candidate) => candidate === raw.protocol)
  if (protocol === undefined) {
    const issue: SettingsIssue = { code: 'profile_protocol', params: { n } }
    if (mode.strict) {
      throw new SettingsValidationError({
        issue,
        detail: `decision-review: profile ${n} protocol must be one of ${LLM_PROTOCOLS.join(', ')}`,
      })
    }
    reportStoredProblem(mode.problems, issue, `stored profile ${n} was dropped: invalid llm protocol`)
    return null
  }
  const defaults = PROTOCOL_DEFAULTS[protocol]
  const name = normalizeProfileName(raw.name, defaults.defaultName, position, mode)
  const endpoint = normalizeRouteField(raw.endpoint, 'endpoint', defaults.endpoint, mode, name)
  const model = normalizeRouteField(raw.model, 'model', defaults.model, mode, name)
  const reasoningEffort = normalizeReasoningEffort(raw.reasoningEffort, defaults.reasoningEffort ?? 'low', mode, name)
  seenIds.add(id)
  return {
    id,
    name,
    kind: 'llm',
    protocol,
    endpoint,
    apiKey,
    model,
    reasoningEffort,
  } satisfies LlmProfile
}

function normalizeProfiles(raw: unknown, mode: NormalizeOptions): CustomProfile[] {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) {
    const issue: SettingsIssue = { code: 'profiles_list' }
    if (mode.strict) throw new SettingsValidationError({ issue, detail: 'decision-review: profiles must be a list' })
    reportStoredProblem(mode.problems, issue, 'stored profiles is not a list; custom profiles were ignored')
    return []
  }
  const out: CustomProfile[] = []
  const seenIds = new Set<string>()
  raw.forEach((item, position) => {
    if (out.length >= PROFILE_MAX_COUNT) {
      const n = position + 1
      const issue: SettingsIssue = { code: 'profile_count', params: { n, max: PROFILE_MAX_COUNT } }
      if (mode.strict) {
        throw new SettingsValidationError({
          issue,
          detail: `decision-review: profile ${n} exceeds the ${PROFILE_MAX_COUNT}-profile limit`,
        })
      }
      reportStoredProblem(mode.problems, issue, `stored profile ${n} was dropped: exceeds ${PROFILE_MAX_COUNT} limit`)
      return
    }
    const profile = normalizeCustomProfile(item, position, seenIds, mode)
    if (profile !== null) out.push(profile)
  })
  return out
}

function normalizeActiveProfileId(
  value: unknown,
  profiles: readonly CustomProfile[],
  { strict, problems }: NormalizeOptions,
): string {
  if (value === undefined || value === null || value === '') return SESSION_PROFILE_ID
  if (typeof value === 'string') {
    const id = value.trim()
    if (id === SESSION_PROFILE_ID || profiles.some((profile) => profile.id === id)) return id
  }
  const issue: SettingsIssue = { code: 'active_profile' }
  if (strict) {
    throw new SettingsValidationError({
      issue,
      detail: 'decision-review: activeProfileId must match session or a configured profile',
    })
  }
  reportStoredProblem(problems, issue, 'stored activeProfileId does not match any profile; Follow session is shown')
  return SESSION_PROFILE_ID
}

function isLegacyFlatSettings(src: Record<string, unknown>): boolean {
  if (Object.hasOwn(src, 'profiles') || Object.hasOwn(src, 'activeProfileId')) return false
  return (
    Object.hasOwn(src, 'engine') ||
    Object.hasOwn(src, 'endpoint') ||
    Object.hasOwn(src, 'apiKey') ||
    Object.hasOwn(src, 'model') ||
    Object.hasOwn(src, 'tConf') ||
    Object.hasOwn(src, 'tHighPred') ||
    Object.hasOwn(src, 'tMedPred') ||
    Object.hasOwn(src, 'tStrongPred') ||
    Object.hasOwn(src, 'tAuth')
  )
}

function migrateLegacyProfiles(
  src: Record<string, unknown>,
  mode: NormalizeOptions,
): { activeProfileId: string; profiles: CustomProfile[] } {
  let legacyEngine: 'decisions' | 'session' = 'decisions'
  if (src.engine !== undefined) {
    if (src.engine === 'decisions' || src.engine === 'session') {
      legacyEngine = src.engine
    } else {
      const issue: SettingsIssue = { code: 'engine' }
      if (mode.strict) {
        throw new SettingsValidationError({
          issue,
          detail: 'decision-review: engine must be one of decisions, session',
        })
      }
      reportStoredProblem(mode.problems, issue, 'stored engine must be one of decisions, session; decisions is shown')
    }
  }
  const defaults = PROTOCOL_DEFAULTS['openai-decisions']
  const migrated: DecisionProfile = {
    id: LEGACY_MIGRATED_PROFILE_ID,
    name: defaults.defaultName,
    kind: 'decision',
    protocol: 'openai-decisions',
    endpoint: normalizeRouteField(src.endpoint, 'endpoint', defaults.endpoint, mode, defaults.defaultName),
    apiKey: typeof src.apiKey === 'string' ? src.apiKey : '',
    model: normalizeRouteField(src.model, 'model', defaults.model, mode, defaults.defaultName),
    tConf: num(src.tConf, THRESHOLD_DEFAULTS.tConf, 'tConf', mode, defaults.defaultName),
    tHighPred: num(src.tHighPred, THRESHOLD_DEFAULTS.tHighPred, 'tHighPred', mode, defaults.defaultName),
    tMedPred: num(src.tMedPred, THRESHOLD_DEFAULTS.tMedPred, 'tMedPred', mode, defaults.defaultName),
    tStrongPred: num(src.tStrongPred, THRESHOLD_DEFAULTS.tStrongPred, 'tStrongPred', mode, defaults.defaultName),
    tAuth: num(src.tAuth, THRESHOLD_DEFAULTS.tAuth, 'tAuth', mode, defaults.defaultName),
  }
  return {
    activeProfileId: legacyEngine === 'session' ? SESSION_PROFILE_ID : migrated.id,
    profiles: [migrated],
  }
}

type RuleProblem = { code: 'rule_invalid' | 'rule_count' | 'rule_length' | 'rule_total'; max?: number; detail: string }

/** Accept a bounded rule or return the problem that prevented it from joining the list. */
function normalizeRule(item: unknown, count: number, total: number): OperatorRule | RuleProblem {
  const condition = isRecord(item) && typeof item.condition === 'string' ? item.condition : ''
  const verdict = isRecord(item) ? RULE_VERDICTS.find((candidate) => candidate === item.verdict) : undefined
  if (verdict === undefined || condition.trim() === '') {
    return { code: 'rule_invalid', detail: 'needs a known verdict and a non-empty condition' }
  }
  if (count >= RULE_MAX_COUNT) {
    return { code: 'rule_count', max: RULE_MAX_COUNT, detail: `exceeds the ${RULE_MAX_COUNT}-rule limit` }
  }
  if (condition.length > RULE_MAX_CONDITION) {
    return {
      code: 'rule_length',
      max: RULE_MAX_CONDITION,
      detail: `has a condition longer than ${RULE_MAX_CONDITION} characters`,
    }
  }
  if (total + condition.length > RULE_MAX_TOTAL) {
    return {
      code: 'rule_total',
      max: RULE_MAX_TOTAL,
      detail: `pushes the conditions past ${RULE_MAX_TOTAL} characters in total`,
    }
  }
  return { condition, verdict }
}

/** Normalize the operator rule list. */
function normalizeRules(raw: unknown, strict: boolean, problems: StoredProblem[]): OperatorRule[] {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) {
    const issue = { code: 'rules_list' } as const
    if (strict) throw new SettingsValidationError({ issue, detail: 'decision-review: rules must be a list' })
    reportStoredProblem(problems, issue, 'stored rules are not a list; all rules were ignored')
    return []
  }
  const out: OperatorRule[] = []
  let total = 0
  raw.forEach((item, position) => {
    const rule = normalizeRule(item, out.length, total)
    if ('code' in rule) {
      const n = position + 1
      const issue: SettingsIssue = { code: rule.code, params: rule.max === undefined ? { n } : { n, max: rule.max } }
      if (strict) throw new SettingsValidationError({ issue, detail: `decision-review: rule ${n} ${rule.detail}` })
      reportStoredProblem(problems, issue, `stored rule ${n} was dropped: it ${rule.detail}`)
      return
    }
    total += rule.condition.length
    out.push(rule)
  })
  return out
}

const RESERVED_EXEMPT_TOOL = 'run_code'

type ExemptToolProblem = {
  code: 'exempt_tool_invalid' | 'exempt_tool_count' | 'exempt_tool_length' | 'exempt_tool_reserved'
  max?: number
  detail: string
}

function normalizeExemptTool(item: unknown, count: number): string | ExemptToolProblem {
  if (typeof item !== 'string') {
    return { code: 'exempt_tool_invalid', detail: 'must be a non-empty tool name without whitespace' }
  }
  const name = item.trim()
  if (name === '' || /[\s\p{Cc}]/u.test(name)) {
    return { code: 'exempt_tool_invalid', detail: 'must be a non-empty tool name without whitespace' }
  }
  if (name === RESERVED_EXEMPT_TOOL) {
    return { code: 'exempt_tool_reserved', detail: 'cannot exempt the reserved run_code wrapper' }
  }
  if (name.length > EXEMPT_TOOL_MAX_LENGTH) {
    return {
      code: 'exempt_tool_length',
      max: EXEMPT_TOOL_MAX_LENGTH,
      detail: `is longer than ${EXEMPT_TOOL_MAX_LENGTH} characters`,
    }
  }
  if (count >= EXEMPT_TOOL_MAX_COUNT) {
    return {
      code: 'exempt_tool_count',
      max: EXEMPT_TOOL_MAX_COUNT,
      detail: `exceeds the ${EXEMPT_TOOL_MAX_COUNT}-tool limit`,
    }
  }
  return name
}

/** Normalize user-configured extra exempt tool names. */
function normalizeExemptTools(raw: unknown, strict: boolean, problems: StoredProblem[]): string[] {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) {
    const issue = { code: 'exempt_tools_list' } as const
    if (strict) throw new SettingsValidationError({ issue, detail: 'decision-review: exemptTools must be a list' })
    reportStoredProblem(problems, issue, 'stored exemptTools is not a list; all custom exempt tools were ignored')
    return []
  }
  const out: string[] = []
  const seen = new Set<string>()
  raw.forEach((item, position) => {
    const entry = normalizeExemptTool(item, out.length)
    if (typeof entry !== 'string') {
      const n = position + 1
      const issue: SettingsIssue = { code: entry.code, params: entry.max === undefined ? { n } : { n, max: entry.max } }
      if (strict) {
        throw new SettingsValidationError({ issue, detail: `decision-review: exempt tool ${n} ${entry.detail}` })
      }
      reportStoredProblem(problems, issue, `stored exempt tool ${n} was dropped: it ${entry.detail}`)
      return
    }
    if (!seen.has(entry)) {
      seen.add(entry)
      out.push(entry)
    }
  })
  return out
}

/** Validate the request timeout: an integer the Abort timer accepts. */
function normalizeTimeout(value: unknown, strict: boolean, problems: StoredProblem[]): number {
  if (value === undefined || value === null || value === '') return DEFAULT_TIMEOUT_MS
  const n = numericValue(value)
  if (Number.isInteger(n) && n >= TIMEOUT_MIN_MS && n <= TIMEOUT_MAX_MS) return n
  const issue: SettingsIssue = { code: 'timeout', params: { min: TIMEOUT_MIN_MS, max: TIMEOUT_MAX_MS } }
  if (strict) {
    throw new SettingsValidationError({
      issue,
      detail: `decision-review: timeoutMs must be an integer between ${TIMEOUT_MIN_MS} and ${TIMEOUT_MAX_MS}`,
    })
  }
  reportStoredProblem(
    problems,
    issue,
    `stored timeoutMs is not an integer between ${TIMEOUT_MIN_MS} and ${TIMEOUT_MAX_MS}; the default ${DEFAULT_TIMEOUT_MS} is shown`,
  )
  return DEFAULT_TIMEOUT_MS
}

/** Merge raw user input over defaults with validation; automatically migrates legacy flat configs. */
export function normalizeSettings(
  raw: unknown,
  { strict = false, problems = [] }: Partial<NormalizeOptions> = {},
): Settings {
  const src = isRecord(raw) ? raw : {}
  const mode = { strict, problems }
  const profileSection = isLegacyFlatSettings(src)
    ? migrateLegacyProfiles(src, mode)
    : (() => {
        const profiles = normalizeProfiles(src.profiles, mode)
        const activeProfileId = normalizeActiveProfileId(src.activeProfileId, profiles, mode)
        return { activeProfileId, profiles }
      })()
  const timeoutMs = normalizeTimeout(src.timeoutMs, strict, problems)
  const denialRoute = normalizeDenialRoute(src.denialRoute, mode)
  return {
    activeProfileId: profileSection.activeProfileId,
    profiles: profileSection.profiles,
    timeoutMs,
    denialRoute,
    rules: normalizeRules(src.rules, strict, problems),
    exemptTools: normalizeExemptTools(src.exemptTools, strict, problems),
  }
}

export function resolveProfileById(settings: Pick<Settings, 'profiles'>, profileId: string): ReviewerProfile | null {
  if (profileId === SESSION_PROFILE_ID) return SESSION_PROFILE
  return settings.profiles.find((profile) => profile.id === profileId) ?? null
}

export function resolveActiveProfile(settings: Pick<Settings, 'activeProfileId' | 'profiles'>): ReviewerProfile {
  return resolveProfileById(settings, settings.activeProfileId) ?? SESSION_PROFILE
}

export function summarizeProfile(profile: ReviewerProfile): ActiveProfileSummary {
  if (profile.kind === 'session') {
    return { id: SESSION_PROFILE_ID, name: null, kind: 'session', protocol: null }
  }
  return { id: profile.id, name: profile.name, kind: profile.kind, protocol: profile.protocol }
}

/** Read the stored settings without ever throwing so the configuration page stays reachable. */
export function loadSettings(settingsPath: string): StoredSettings {
  let text
  try {
    text = fs.readFileSync(settingsPath, 'utf8')
  } catch (error) {
    const code = errorCode(error)
    if (code === 'ENOENT') return { settings: normalizeSettings(undefined), problems: [], damaged: false }
    return damagedSettings(
      { code: 'file_unreadable' },
      `the stored settings file could not be read (${code ?? 'unknown error'}); defaults are shown`,
    )
  }
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return damagedSettings({ code: 'file_json' }, 'the stored settings file is not valid JSON; defaults are shown')
  }
  if (!isRecord(raw)) {
    return damagedSettings(
      { code: 'file_object' },
      'the stored settings file does not hold a JSON object; defaults are shown',
    )
  }
  const problems: StoredProblem[] = []
  return { settings: normalizeSettings(raw, { problems }), problems, damaged: false }
}

function damagedSettings(issue: SettingsIssue, detail: string): StoredSettings {
  const problems: StoredProblem[] = []
  reportStoredProblem(problems, issue, detail)
  return { settings: normalizeSettings(undefined), problems, damaged: true }
}

export function saveSettings(settingsPath: string, next: Settings): void {
  const temp = `${settingsPath}.${process.pid}.tmp`
  fs.writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 })
  fs.renameSync(temp, settingsPath)
}

function publicProfile(profile: CustomProfile): PublicCustomProfile {
  const { apiKey, ...visible } = profile
  return { ...visible, hasApiKey: apiKey !== '' }
}

/** Settings as the browser may see them: stored API keys never leave the host. */
export function publicSettings(settings: Settings): PublicSettings {
  return {
    activeProfileId: settings.activeProfileId,
    profiles: settings.profiles.map(publicProfile),
    timeoutMs: settings.timeoutMs,
    denialRoute: settings.denialRoute,
    rules: settings.rules,
    exemptTools: settings.exemptTools,
  }
}

/** Overlay one browser update onto the stored settings. Each profile's API key is
 * write-only: absent/empty keeps the stored key, non-empty replaces it, `clearApiKey: true` removes it. */
export function mergeSettingsUpdate(current: Settings, update: Record<string, unknown>): Record<string, unknown> {
  const existingById = new Map(current.profiles.map((profile) => [profile.id, profile]))
  const merged: Record<string, unknown> = { ...current, ...update }
  if (Array.isArray(update.profiles)) {
    merged.profiles = update.profiles.map((entry) => {
      if (!isRecord(entry)) return entry
      const { apiKey, clearApiKey, hasApiKey, ...rest } = entry
      const id = typeof entry.id === 'string' ? entry.id.trim() : ''
      const existing = existingById.get(id)
      const next: Record<string, unknown> = { ...rest }
      if (clearApiKey === true) next.apiKey = ''
      else if (typeof apiKey === 'string' && apiKey !== '') next.apiKey = apiKey
      else next.apiKey = existing?.apiKey ?? ''
      return next
    })
  }
  return merged
}

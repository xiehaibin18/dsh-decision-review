import {
  PROFILE_NAME_MAX_LENGTH,
  PROTOCOL_DEFAULTS,
  SESSION_PROFILE_ID,
  THRESHOLD_DEFAULTS,
  THRESHOLDS,
  type ActiveProfileSummary,
  type CustomProfileUpdate,
  type DecisionProtocol,
  type LlmProtocol,
  type ProfileKind,
  type ProfileProtocol,
  type PublicCustomProfile,
  type PublicDecisionProfile,
  type PublicLlmProfile,
  type Threshold,
} from '../shared/contracts.js'
import { numericValue } from '../shared/decimal-number.js'
import type { Translate } from './messages.js'

export type DraftDecisionProfile = Omit<PublicDecisionProfile, Threshold> &
  Record<Threshold, number | string> & {
    apiKeyInput: string
    clearApiKey: boolean
  }

export type DraftLlmProfile = PublicLlmProfile & {
  apiKeyInput: string
  clearApiKey: boolean
}

export type DraftCustomProfile = DraftDecisionProfile | DraftLlmProfile

export interface ProfileValidation {
  nameInvalid: boolean
  endpointInvalid: boolean
  modelInvalid: boolean
  parsedThresholds: Record<Threshold, number | null>
  invalidThresholds: Threshold[]
  valid: boolean
}

export function isHttpEndpoint(value: string): boolean {
  const trimmed = value.trim()
  if (!/^https?:\/\/[^/\\]/i.test(trimmed) || /[\s\\]/.test(trimmed)) return false
  try {
    const url = new URL(trimmed)
    return url.hostname !== '' && url.username === '' && url.password === ''
  } catch {
    return false
  }
}

export function toDraftProfile(profile: PublicCustomProfile): DraftCustomProfile {
  return {
    ...profile,
    apiKeyInput: '',
    clearApiKey: false,
  }
}

export function toDraftProfiles(profiles: readonly PublicCustomProfile[]): DraftCustomProfile[] {
  return profiles.map(toDraftProfile)
}

export function parseProfileThresholds(draft: Record<Threshold, number | string>): Record<Threshold, number | null> {
  const parse = (value: number | string) => {
    const score = numericValue(value)
    return Number.isFinite(score) && score >= 0 && score <= 1 ? score : null
  }
  return {
    tConf: parse(draft.tConf),
    tHighPred: parse(draft.tHighPred),
    tMedPred: parse(draft.tMedPred),
    tStrongPred: parse(draft.tStrongPred),
    tAuth: parse(draft.tAuth),
  }
}

export function validateDraftProfile(profile: DraftCustomProfile): ProfileValidation {
  const name = profile.name.trim()
  const nameInvalid = name === '' || name.length > PROFILE_NAME_MAX_LENGTH
  const endpointInvalid = !isHttpEndpoint(profile.endpoint)
  const modelInvalid = profile.model.trim() === ''
  const parsedThresholds =
    profile.kind === 'decision'
      ? parseProfileThresholds(profile)
      : { tConf: null, tHighPred: null, tMedPred: null, tStrongPred: null, tAuth: null }
  const invalidThresholds =
    profile.kind === 'decision' ? THRESHOLDS.filter((field) => parsedThresholds[field] === null) : []
  return {
    nameInvalid,
    endpointInvalid,
    modelInvalid,
    parsedThresholds,
    invalidThresholds,
    valid: !nameInvalid && !endpointInvalid && !modelInvalid && invalidThresholds.length === 0,
  }
}

export function toProfileUpdates(
  drafts: readonly DraftCustomProfile[],
  savedById: ReadonlyMap<string, PublicCustomProfile>,
): CustomProfileUpdate[] {
  return drafts.map((draft) => {
    const keyFields: { apiKey?: string; clearApiKey?: boolean } = {}
    if (draft.apiKeyInput !== '') keyFields.apiKey = draft.apiKeyInput
    if (draft.clearApiKey) keyFields.clearApiKey = true
    if (draft.kind === 'decision') {
      const saved = savedById.get(draft.id)
      const fallback = saved?.kind === 'decision' ? saved : THRESHOLD_DEFAULTS
      const parsed = parseProfileThresholds(draft)
      return {
        id: draft.id,
        name: draft.name.trim(),
        kind: 'decision',
        protocol: draft.protocol,
        endpoint: draft.endpoint.trim(),
        model: draft.model.trim(),
        tConf: parsed.tConf ?? fallback.tConf,
        tHighPred: parsed.tHighPred ?? fallback.tHighPred,
        tMedPred: parsed.tMedPred ?? fallback.tMedPred,
        tStrongPred: parsed.tStrongPred ?? fallback.tStrongPred,
        tAuth: parsed.tAuth ?? fallback.tAuth,
        ...keyFields,
      }
    }
    return {
      id: draft.id,
      name: draft.name.trim(),
      kind: 'llm',
      protocol: draft.protocol,
      endpoint: draft.endpoint.trim(),
      model: draft.model.trim(),
      reasoningEffort: draft.reasoningEffort,
      ...keyFields,
    }
  })
}

function uniqueProfileId(base: string, existing: readonly DraftCustomProfile[]): string {
  const taken = new Set<string>([SESSION_PROFILE_ID, ...existing.map((p) => p.id)])
  if (!taken.has(base)) return base
  let index = 2
  while (taken.has(`${base}-${index}`)) index += 1
  return `${base}-${index}`
}

function uniqueProfileName(base: string, existing: readonly DraftCustomProfile[]): string {
  const taken = new Set(existing.map((p) => p.name.trim().toLowerCase()))
  if (!taken.has(base.toLowerCase())) return base
  let index = 2
  while (taken.has(`${base} ${index}`.toLowerCase())) index += 1
  return `${base} ${index}`
}

export function createDraftProfile(
  protocol: ProfileProtocol,
  existing: readonly DraftCustomProfile[],
): DraftCustomProfile {
  const defaults = PROTOCOL_DEFAULTS[protocol]
  const id = uniqueProfileId(protocol, existing)
  const name = uniqueProfileName(defaults.defaultName, existing)
  if (defaults.kind === 'decision') {
    return {
      id,
      name,
      kind: 'decision',
      protocol: protocol as DecisionProtocol,
      endpoint: defaults.endpoint,
      model: defaults.model,
      hasApiKey: false,
      apiKeyInput: '',
      clearApiKey: false,
      ...THRESHOLD_DEFAULTS,
    }
  }
  return {
    id,
    name,
    kind: 'llm',
    protocol: protocol as LlmProtocol,
    endpoint: defaults.endpoint,
    model: defaults.model,
    reasoningEffort: defaults.reasoningEffort ?? 'low',
    hasApiKey: false,
    apiKeyInput: '',
    clearApiKey: false,
  }
}

export function switchDecisionProtocol(
  profile: DraftDecisionProfile,
  nextProtocol: DecisionProtocol,
): DraftDecisionProfile {
  if (profile.protocol === nextProtocol) return profile
  const prevDefaults = PROTOCOL_DEFAULTS[profile.protocol]
  const nextDefaults = PROTOCOL_DEFAULTS[nextProtocol]
  const endpoint =
    profile.endpoint.trim() === '' || profile.endpoint.trim() === prevDefaults.endpoint
      ? nextDefaults.endpoint
      : profile.endpoint
  const model =
    profile.model.trim() === '' || profile.model.trim() === prevDefaults.model ? nextDefaults.model : profile.model
  return { ...profile, protocol: nextProtocol, endpoint, model }
}

export function formatProfileLabel(t: Translate, profile?: ActiveProfileSummary | null): string {
  if (!profile || profile.kind === 'session' || !profile.name) return t('profile.session.name')
  return profile.name
}

export function formatProtocolLabel(t: Translate, protocol: ProfileProtocol): string {
  return t(`profile.protocol.${protocol}`)
}

export function formatKindLabel(t: Translate, kind: ProfileKind): string {
  return t(`profile.kind.${kind}`)
}

export function endpointHostPreview(endpoint: string): string {
  try {
    const url = new URL(endpoint.trim())
    return url.host
  } catch {
    return ''
  }
}

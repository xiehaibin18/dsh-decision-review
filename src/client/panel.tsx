/** @jsxRuntime classic */
import * as React from 'react'
import {
  EXEMPT_TOOL_MAX_COUNT,
  RULE_MAX_COUNT,
  SESSION_PROFILE_ID,
  type ConfigResponse,
  type DenialRoute,
  type ProfileProtocol,
  type PublicCustomProfile,
  type PublicSettings,
  type SettingsUpdate,
  type TestResult,
} from '../shared/contracts.js'
import { reportError, type ApiError, type ReviewApi } from './api.js'
import { ChoiceField } from './choice-field.js'
import { SettingField, TechnicalDetails } from './components.js'
import { formatExemptTools, parseExemptToolsInput } from './exempt-tools.js'
import { settingsIssueText, type ResolveText, type Translate } from './messages.js'
import { ProfilesEditor } from './profiles-editor.js'
import {
  createDraftProfile,
  formatProtocolLabel,
  toDraftProfiles,
  toProfileUpdates,
  validateDraftProfile,
  type DraftCustomProfile,
} from './profiles.js'
import { RulesEditor } from './rules-editor.js'
import { draftRules, ruleData, validateRules, type DraftRule, type RuleChanges } from './rules.js'
import { SmokeTest } from './smoke-test.js'
import { NOTE } from './styles.js'
import { formatTimeoutSeconds, parseTimeoutSeconds, TIMEOUT_SECONDS_RANGE } from './timeout.js'
import { Button } from './ui/button.js'
import { Input } from './ui/input.js'

interface DraftSharedSettings {
  activeProfileId: string
  denialRoute: DenialRoute
  timeoutSeconds: string
  exemptToolsInput: string
}

interface ConfigPanelProps {
  t: Translate
  resolveText: ResolveText
  api: ReviewApi
}

type LoadState = { api: ReviewApi } & (
  { status: 'loading' } | { status: 'ready'; config: ConfigResponse } | { status: 'error'; error: ApiError }
)

export function ConfigPanel({ t, resolveText, api }: ConfigPanelProps) {
  const [load, setLoad] = React.useState<LoadState>({ api, status: 'loading' })
  const loadedApi = React.useRef<ReviewApi | null>(null)

  React.useEffect(() => {
    // Fast Refresh reruns effects. Keep the loaded form and its draft for the same API.
    if (loadedApi.current === api) return
    loadedApi.current = null
    const controller = new AbortController()
    const { signal } = controller
    api.loadConfig(signal).then(
      (config) => {
        if (signal.aborted) return
        loadedApi.current = api
        setLoad({ api, status: 'ready', config })
      },
      (error) => {
        if (!signal.aborted) setLoad({ api, status: 'error', error: reportError('load.error', error) })
      },
    )
    return () => controller.abort()
  }, [api])

  if (load.api !== api) {
    setLoad({ api, status: 'loading' })
  } else if (load.status === 'ready') {
    return <SettingsForm t={t} resolveText={resolveText} api={api} initialConfig={load.config} />
  } else if (load.status === 'error') {
    return <RequestError t={t} error={load.error} />
  }
  return (
    <p role="status" style={NOTE}>
      {t('panel.loading')}
    </p>
  )
}

function SettingsForm({ t, resolveText, api, initialConfig }: ConfigPanelProps & { initialConfig: ConfigResponse }) {
  const [shared, setShared] = React.useState<DraftSharedSettings>(() => draftShared(initialConfig.settings))
  const [profiles, setProfiles] = React.useState<DraftCustomProfile[]>(() =>
    toDraftProfiles(initialConfig.settings.profiles),
  )
  const [selectedProfileId, setSelectedProfileId] = React.useState<string>(() => {
    const broken = initialConfig.settings.profiles.find((p) => p.endpoint === '' || p.model === '')
    return broken?.id ?? initialConfig.settings.activeProfileId
  })
  const [rules, setRules] = React.useState<DraftRule[]>(() => draftRules(initialConfig.settings.rules, { current: 1 }))
  const [problems, setProblems] = React.useState(initialConfig.problems)
  const [error, setError] = React.useState<ApiError | null>(null)
  const [saving, setSaving] = React.useState(false)
  const [saved, setSaved] = React.useState(false)
  const [testing, setTesting] = React.useState(false)
  const [results, setResults] = React.useState<TestResult[] | null>(null)
  const [showMissing, setShowMissing] = React.useState(false)
  const [baseline, setBaseline] = React.useState(() =>
    savedForm(shared, profiles, rules, initialConfig.settings.profiles),
  )
  const nextRuleId = React.useRef(rules.length + 1)
  const lastAddedId = React.useRef<number | null>(null)
  // A save response must not overwrite edits made while it was in flight.
  const editVersion = React.useRef(0)
  const saveRequest = React.useRef<AbortController | null>(null)
  const testRequest = React.useRef<AbortController | null>(null)

  React.useEffect(() => {
    if (saveRequest.current?.signal.aborted) {
      saveRequest.current = null
      setSaving(false)
    }
    if (testRequest.current?.signal.aborted) {
      testRequest.current = null
      setTesting(false)
    }
    return () => {
      saveRequest.current?.abort()
      testRequest.current?.abort()
    }
  }, [])

  const activeCustom = profiles.find((profile) => profile.id === shared.activeProfileId) ?? null
  const activeKind = activeCustom?.kind ?? 'session'
  const selectedCustom = profiles.find((profile) => profile.id === selectedProfileId) ?? null
  const smokeTarget = selectedCustom ?? activeCustom
  const dirty = formSnapshot(shared, profiles, rules) !== baseline.snapshot
  const validation = validateRules(rules)
  const timeoutMs = parseTimeoutSeconds(shared.timeoutSeconds)
  const parsedExemptTools = parseExemptToolsInput(shared.exemptToolsInput)
  const profileValidations = profiles.map((profile) => ({
    profile,
    result: validateDraftProfile(profile),
  }))
  const invalidProfiles = profileValidations.filter(({ result }) => !result.valid)
  const invalidFieldNames = [
    ...invalidProfiles.map(({ profile }) => profile.name.trim() || profile.id),
    ...(timeoutMs === null ? [t('timeout.label')] : []),
    ...(!parsedExemptTools.ok ? [t('exempt.label')] : []),
  ]
  const timeoutError = showMissing && timeoutMs === null ? t('issue.timeout', TIMEOUT_SECONDS_RANGE) : null
  const exemptToolsError = showMissing && !parsedExemptTools.ok ? settingsIssueText(t, parsedExemptTools.issue) : null
  const { runtime } = initialConfig
  const runtimeState = !runtime ? 'runtime.pending' : runtime.accepting ? 'runtime.accepting' : 'runtime.closed'
  const statusKind = problems.length ? 'paused' : !runtime ? 'pending' : runtime.accepting ? 'accepting' : 'closed'
  const status = t(problems.length ? 'runtime.paused' : runtimeState)

  function clearSmokeTest() {
    testRequest.current?.abort()
    testRequest.current = null
    setTesting(false)
    setResults(null)
  }

  function markEdited() {
    editVersion.current += 1
    clearSmokeTest()
    if (error?.key === 'test.error') setError(null)
  }

  function setSharedField<K extends keyof DraftSharedSettings>(field: K, value: DraftSharedSettings[K]) {
    markEdited()
    setShared((prev) => ({ ...prev, [field]: value }))
  }

  function selectProfile(id: string) {
    setSelectedProfileId(id)
    clearSmokeTest()
  }

  function activateProfile(id: string) {
    markEdited()
    setShared((prev) => ({ ...prev, activeProfileId: id }))
    setSelectedProfileId(id)
  }

  function addProfile(protocol: ProfileProtocol) {
    const next = createDraftProfile(protocol, profiles)
    markEdited()
    setProfiles((prev) => [...prev, next])
    setSelectedProfileId(next.id)
  }

  function updateProfile(id: string, updater: (prev: DraftCustomProfile) => DraftCustomProfile) {
    markEdited()
    setProfiles((prev) => prev.map((profile) => (profile.id === id ? updater(profile) : profile)))
  }

  function removeProfile(id: string) {
    markEdited()
    const nextProfiles = profiles.filter((profile) => profile.id !== id)
    const nextActiveId = shared.activeProfileId === id ? SESSION_PROFILE_ID : shared.activeProfileId
    setProfiles(nextProfiles)
    if (shared.activeProfileId === id) {
      setShared((prev) => ({ ...prev, activeProfileId: SESSION_PROFILE_ID }))
    }
    if (selectedProfileId === id) {
      setSelectedProfileId(nextActiveId)
    }
  }

  function addRule() {
    if (rules.length >= RULE_MAX_COUNT) return
    const id = nextRuleId.current++
    lastAddedId.current = id
    markEdited()
    setRules((prev) => [...prev, { id, condition: '', verdict: 'ask' }])
  }

  function changeRule(id: number, changes: RuleChanges) {
    markEdited()
    setRules((prev) => prev.map((rule) => (rule.id === id ? { ...rule, ...changes } : rule)))
  }

  function removeRule(id: number) {
    markEdited()
    setRules((prev) => prev.filter((rule) => rule.id !== id))
  }

  function focusInvalidSetting(event: React.MouseEvent<HTMLButtonElement>) {
    const firstBroken = invalidProfiles[0]
    if (firstBroken && selectedProfileId !== firstBroken.profile.id) {
      setSelectedProfileId(firstBroken.profile.id)
    }
    const panel = event.currentTarget.closest('.decision-review-panel')
    const input = panel?.querySelector<HTMLInputElement>('input[aria-invalid=true]')
    const details = input?.closest('details')
    if (details) details.open = true
    input?.focus()
  }

  async function save() {
    if (saveRequest.current) return
    if (!validation.valid || timeoutMs === null || !parsedExemptTools.ok || invalidProfiles.length > 0) {
      setShowMissing(true)
      if (invalidProfiles.length > 0 && !invalidProfiles.some(({ profile }) => profile.id === selectedProfileId)) {
        setSelectedProfileId(invalidProfiles[0].profile.id)
      }
      return
    }
    const startVersion = editVersion.current
    const update: SettingsUpdate = {
      activeProfileId: shared.activeProfileId,
      profiles: toProfileUpdates(profiles, baseline.savedById),
      denialRoute: shared.denialRoute,
      timeoutMs,
      rules: ruleData(validation.rules),
      exemptTools: parsedExemptTools.tools,
    }
    const controller = new AbortController()
    const { signal } = controller
    saveRequest.current = controller
    clearSmokeTest()
    setSaving(true)
    setSaved(false)
    setError(null)
    try {
      const payload = await api.saveSettings(update, signal)
      if (signal.aborted) return
      const persistedShared = draftShared(payload.settings)
      const persistedProfiles = toDraftProfiles(payload.settings.profiles)
      const persistedRules = draftRules(payload.settings.rules, nextRuleId, rules)
      setBaseline(savedForm(persistedShared, persistedProfiles, persistedRules, payload.settings.profiles))
      if (editVersion.current === startVersion) {
        setShared(persistedShared)
        setProfiles(persistedProfiles)
        setRules(persistedRules)
        setShowMissing(false)
      } else {
        const persistedById = new Map(payload.settings.profiles.map((p) => [p.id, p]))
        setProfiles((prev) =>
          prev.map((p) => {
            const matched = persistedById.get(p.id)
            return matched ? { ...p, hasApiKey: matched.hasApiKey } : p
          }),
        )
      }
      setSaved(true)
      setProblems(payload.problems)
    } catch (err) {
      if (!signal.aborted) setError(reportError('save.error', err))
    } finally {
      if (!signal.aborted) {
        saveRequest.current = null
        setSaving(false)
      }
    }
  }

  async function runTest() {
    if (testRequest.current || saveRequest.current || !smokeTarget || dirty) return
    const controller = new AbortController()
    const { signal } = controller
    testRequest.current = controller
    setTesting(true)
    setResults(null)
    setError(null)
    try {
      const payload = await api.runSmokeTest(signal, smokeTarget.id)
      if (!signal.aborted) setResults(payload.results)
    } catch (err) {
      if (!signal.aborted) setError(reportError('test.error', err))
    } finally {
      if (!signal.aborted) {
        testRequest.current = null
        setTesting(false)
      }
    }
  }

  return (
    <div className="decision-review-panel">
      <header className="decision-review-header">
        <div className="decision-review-header-top">
          <h2 className="decision-review-title">{t('panel.title')}</h2>
          <span className="decision-review-status-badge" data-state={statusKind}>
            <span className="decision-review-status-dot" aria-hidden="true" />
            <span>
              {t('runtime.status', {
                state: runtime?.active ? t('runtime.active', { state: status, count: runtime.active }) : status,
              })}
            </span>
          </span>
        </div>
        <p className="decision-review-subtitle">{t('panel.desc')}</p>
      </header>

      {problems.length > 0 && (
        <div role="alert" className="decision-review-alert">
          <div className="decision-review-alert-title">
            <AlertIcon />
            <span>{t('problems.title')}</span>
          </div>
          <p className="decision-review-field-description">{t('problems.desc')}</p>
          <TechnicalDetails
            t={t}
            label={t('problems.details')}
            detail={
              <ul className="decision-review-alert-list">
                {problems.map((issue, i) => (
                  <li key={i}>{settingsIssueText(t, issue, true)}</li>
                ))}
              </ul>
            }
          />
        </div>
      )}

      <ProfilesEditor
        t={t}
        activeProfileId={shared.activeProfileId}
        selectedProfileId={selectedProfileId}
        profiles={profiles}
        savedById={baseline.savedById}
        showErrors={showMissing}
        hasBrokenProfiles={invalidProfiles.length > 0 && (showMissing || problems.length > 0)}
        onSelectProfile={selectProfile}
        onActivateProfile={activateProfile}
        onAddProfile={addProfile}
        onUpdateProfile={updateProfile}
        onRemoveProfile={removeProfile}
      />

      <section className="decision-review-card decision-review-section">
        <div className="decision-review-section-header">
          <h2 className="decision-review-section-title">{t('shared.title')}</h2>
          <p className="decision-review-field-description">{t('shared.desc')}</p>
        </div>
        <ChoiceField<DenialRoute>
          label={t('denialroute.label')}
          hint={t('denialroute.hint')}
          value={shared.denialRoute ?? 'ask'}
          items={[
            { value: 'ask', label: t('denialroute.ask') },
            { value: 'final', label: t('denialroute.final') },
          ]}
          onChange={(value) => setSharedField('denialRoute', value)}
        />
        <hr className="decision-review-divider" />
        <SettingField label={t('timeout.label')} hint={t('timeout.hint', TIMEOUT_SECONDS_RANGE)} error={timeoutError}>
          {(control) => (
            <Input
              {...control}
              type="text"
              inputMode="decimal"
              value={shared.timeoutSeconds}
              onValueChange={(value) => setSharedField('timeoutSeconds', value)}
              aria-invalid={timeoutError ? true : undefined}
              className="decision-review-timeout"
            />
          )}
        </SettingField>
        <hr className="decision-review-divider" />
        <SettingField
          label={t('exempt.label')}
          hint={t('exempt.hint', { max: EXEMPT_TOOL_MAX_COUNT })}
          error={exemptToolsError}
        >
          {(control) => (
            <Input
              {...control}
              type="text"
              value={shared.exemptToolsInput}
              placeholder={t('exempt.placeholder')}
              onValueChange={(value) => setSharedField('exemptToolsInput', value)}
              aria-invalid={exemptToolsError ? true : undefined}
              className="decision-review-exempt-tools"
            />
          )}
        </SettingField>
      </section>

      <RulesEditor
        t={t}
        engine={activeKind}
        rules={rules}
        validation={validation}
        showMissing={showMissing}
        lastAddedId={lastAddedId.current}
        onAdd={addRule}
        onChange={changeRule}
        onRemove={removeRule}
      />

      <div className="decision-review-action-bar">
        <Button
          onClick={() => {
            void save()
          }}
          disabled={saving}
          className="decision-review-save-button"
        >
          {t(saving ? 'saving' : 'save')}
        </Button>
        {showMissing && !validation.valid ? (
          <span role="alert" className="decision-review-action-error">
            {t('save.invalid')}
          </span>
        ) : null}
        {showMissing && invalidFieldNames.length > 0 ? (
          <span role="alert" className="decision-review-action-error">
            <button type="button" className="decision-review-field-error-link" onClick={focusInvalidSetting}>
              {t('save.fieldsInvalid', { fields: invalidFieldNames.join(', ') })}
            </button>
          </span>
        ) : saved && !dirty && validation.valid ? (
          <span role="status" className="decision-review-action-saved">
            <svg
              aria-hidden="true"
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="M20 6 9 17l-5-5" />
            </svg>
            <span>{t('saved')}</span>
          </span>
        ) : null}
      </div>
      {error && <RequestError t={t} error={error} />}
      <SmokeTest
        t={t}
        resolveText={resolveText}
        target={
          smokeTarget
            ? {
                name: smokeTarget.name.trim() || smokeTarget.id,
                protocolLabel: formatProtocolLabel(t, smokeTarget.protocol),
              }
            : null
        }
        dirty={dirty}
        saving={saving}
        running={testing}
        onRun={() => {
          void runTest()
        }}
        results={results}
      />
    </div>
  )
}

function AlertIcon() {
  return (
    <svg
      aria-hidden="true"
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="decision-review-alert-icon"
    >
      <circle cx="12" cy="12" r="10" />
      <line x1="12" x2="12" y1="8" y2="12" />
      <line x1="12" x2="12.01" y1="16" y2="16" />
    </svg>
  )
}

function RequestError({ t, error }: { t: Translate; error: ApiError }) {
  return (
    <div role="alert" className="decision-review-alert">
      <div className="decision-review-alert-title">
        <AlertIcon />
        <span>{t(error.key)}</span>
      </div>
      {error.issue ? (
        <div className="decision-review-alert-message">{settingsIssueText(t, error.issue)}</div>
      ) : (
        <TechnicalDetails
          t={t}
          detail={[error.status ? t('error.http', { status: error.status }) : '', error.detail]
            .filter(Boolean)
            .join('\n')}
        />
      )}
    </div>
  )
}

function draftShared(settings: PublicSettings): DraftSharedSettings {
  return {
    activeProfileId: settings.activeProfileId,
    denialRoute: settings.denialRoute,
    timeoutSeconds: formatTimeoutSeconds(settings.timeoutMs),
    exemptToolsInput: formatExemptTools(settings.exemptTools ?? []),
  }
}

function formSnapshot(shared: DraftSharedSettings, profiles: readonly DraftCustomProfile[], rules: DraftRule[]) {
  return JSON.stringify([shared, profiles, ruleData(rules)])
}

function savedForm(
  shared: DraftSharedSettings,
  profiles: readonly DraftCustomProfile[],
  rules: DraftRule[],
  persistedProfiles: readonly PublicCustomProfile[],
) {
  return {
    snapshot: formSnapshot(shared, profiles, rules),
    savedById: new Map(persistedProfiles.map((profile) => [profile.id, profile])),
  }
}

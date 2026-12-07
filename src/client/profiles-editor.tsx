/** @jsxRuntime classic */
import * as React from 'react'
import {
  DECISION_PROTOCOLS,
  PROFILE_MAX_COUNT,
  PROFILE_NAME_MAX_LENGTH,
  PROTOCOL_DEFAULTS,
  REASONING_EFFORTS,
  SESSION_PROFILE_ID,
  THRESHOLD_DEFAULTS,
  type DecisionProtocol,
  type ProfileProtocol,
  type PublicCustomProfile,
  type ReasoningEffort,
  type Threshold,
} from '../shared/contracts.js'
import { ChoiceField } from './choice-field.js'
import { SettingField } from './components.js'
import type { Translate } from './messages.js'
import {
  endpointHostPreview,
  formatKindLabel,
  formatProtocolLabel,
  switchDecisionProtocol,
  validateDraftProfile,
  type DraftCustomProfile,
  type DraftDecisionProfile,
  type DraftLlmProfile,
} from './profiles.js'
import { SelectField } from './select-field.js'
import { ThresholdEditor } from './threshold-editor.js'
import { Button } from './ui/button.js'
import { Input } from './ui/input.js'
import { PasswordInput } from './ui/password-input.js'

interface ProfilesEditorProps {
  t: Translate
  activeProfileId: string
  selectedProfileId: string
  profiles: readonly DraftCustomProfile[]
  savedById: ReadonlyMap<string, PublicCustomProfile>
  showErrors: boolean
  hasBrokenProfiles: boolean
  onSelectProfile: (id: string) => void
  onActivateProfile: (id: string) => void
  onAddProfile: (protocol: ProfileProtocol) => void
  onUpdateProfile: (id: string, updater: (prev: DraftCustomProfile) => DraftCustomProfile) => void
  onRemoveProfile: (id: string) => void
}

export function ProfilesEditor({
  t,
  activeProfileId,
  selectedProfileId,
  profiles,
  savedById,
  showErrors,
  hasBrokenProfiles,
  onSelectProfile,
  onActivateProfile,
  onAddProfile,
  onUpdateProfile,
  onRemoveProfile,
}: ProfilesEditorProps) {
  const [adding, setAdding] = React.useState(false)
  const atLimit = profiles.length >= PROFILE_MAX_COUNT
  const selectedCustom = profiles.find((profile) => profile.id === selectedProfileId) ?? null
  const totalCount = profiles.length + 1

  function handleAdd(protocol: ProfileProtocol) {
    setAdding(false)
    onAddProfile(protocol)
  }

  return (
    <section className="decision-review-card decision-review-profiles">
      <div className="decision-review-profiles-header">
        <div className="decision-review-profiles-title-row">
          <div className="decision-review-profiles-title-group">
            <h2 className="decision-review-section-title">{t('profiles.title')}</h2>
            <span className="decision-review-rules-summary">{t('profiles.count', { count: totalCount })}</span>
          </div>
          <Button
            variant={adding ? 'ghost' : 'outline'}
            size="sm"
            disabled={!adding && atLimit}
            onClick={() => setAdding((prev) => !prev)}
            className="decision-review-profiles-add-btn"
          >
            {adding ? t('profiles.add.cancel') : `+ ${t('profiles.add')}`}
          </Button>
        </div>
        <p className="decision-review-field-description">{t('profiles.desc')}</p>
      </div>

      {adding && (
        <div className="decision-review-profile-creator" role="region" aria-label={t('profiles.add')}>
          <p className="decision-review-profile-creator-lead">{t('profiles.add.choose')}</p>
          <div className="decision-review-profile-creator-grid">
            <div className="decision-review-profile-creator-group">
              <div className="decision-review-profile-creator-group-head">
                <span className="decision-review-profile-kind-chip" data-kind="llm">
                  {t('profiles.add.llmTitle')}
                </span>
                <span className="decision-review-field-description">{t('profiles.add.llmDesc')}</span>
              </div>
              <button
                type="button"
                className="decision-review-profile-preset"
                onClick={() => handleAdd('openai-responses')}
              >
                <span className="decision-review-profile-preset-title">{t('profiles.preset.openai-responses')}</span>
                <span className="decision-review-profile-preset-desc">
                  {t('profiles.preset.openai-responses.desc')}
                </span>
              </button>
            </div>
            <div className="decision-review-profile-creator-group">
              <div className="decision-review-profile-creator-group-head">
                <span className="decision-review-profile-kind-chip" data-kind="decision">
                  {t('profiles.add.decisionTitle')}
                </span>
                <span className="decision-review-field-description">{t('profiles.add.decisionDesc')}</span>
              </div>
              <div className="decision-review-profile-preset-stack">
                <button
                  type="button"
                  className="decision-review-profile-preset"
                  onClick={() => handleAdd('google-decisions')}
                >
                  <span className="decision-review-profile-preset-title">{t('profiles.preset.google-decisions')}</span>
                  <span className="decision-review-profile-preset-desc">
                    {t('profiles.preset.google-decisions.desc')}
                  </span>
                </button>
                <button
                  type="button"
                  className="decision-review-profile-preset"
                  onClick={() => handleAdd('openai-decisions')}
                >
                  <span className="decision-review-profile-preset-title">{t('profiles.preset.openai-decisions')}</span>
                  <span className="decision-review-profile-preset-desc">
                    {t('profiles.preset.openai-decisions.desc')}
                  </span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {hasBrokenProfiles && <p className="decision-review-repair-note">{t('profile.repair')}</p>}

      <div className="decision-review-profile-list" role="list">
        <ProfileRow
          t={t}
          id={SESSION_PROFILE_ID}
          name={t('profile.session.name')}
          subtitle={t('profile.session.subtitle')}
          kind="session"
          tag={t('profile.session.builtin')}
          active={activeProfileId === SESSION_PROFILE_ID}
          selected={selectedCustom === null}
          isNew={false}
          missingKey={false}
          needsFix={false}
          deletable={false}
          onSelect={() => onSelectProfile(SESSION_PROFILE_ID)}
          onActivate={() => onActivateProfile(SESSION_PROFILE_ID)}
        />
        {profiles.map((profile) => {
          const validation = validateDraftProfile(profile)
          const saved = savedById.get(profile.id)
          const isNew = saved === undefined
          const missingKey = (profile.clearApiKey || !profile.hasApiKey) && profile.apiKeyInput.trim() === ''
          const needsFix = !validation.valid
          const host = endpointHostPreview(profile.endpoint)
          const subtitle = [profile.model.trim() || '—', host].filter(Boolean).join(' · ')
          return (
            <ProfileRow
              key={profile.id}
              t={t}
              id={profile.id}
              name={profile.name.trim() || profile.id}
              subtitle={subtitle}
              kind={profile.kind}
              tag={`${formatKindLabel(t, profile.kind)} · ${formatProtocolLabel(t, profile.protocol)}`}
              active={activeProfileId === profile.id}
              selected={selectedCustom?.id === profile.id}
              isNew={isNew}
              missingKey={missingKey}
              needsFix={needsFix}
              deletable
              onSelect={() => onSelectProfile(profile.id)}
              onActivate={() => onActivateProfile(profile.id)}
              onRemove={() => onRemoveProfile(profile.id)}
            />
          )
        })}
      </div>

      {selectedCustom === null ? (
        <div className="decision-review-subpanel decision-review-profile-inspector">
          <div className="decision-review-profile-inspector-head">
            <div className="decision-review-profile-inspector-title">
              <h3>{t('profile.session.name')}</h3>
              <span className="decision-review-profile-kind-chip" data-kind="session">
                {t('profile.session.builtin')}
              </span>
            </div>
            {activeProfileId === SESSION_PROFILE_ID ? (
              <span className="decision-review-profile-pill" data-tone="active">
                {t('profile.active')}
              </span>
            ) : (
              <Button variant="outline" size="sm" onClick={() => onActivateProfile(SESSION_PROFILE_ID)}>
                {t('profile.use')}
              </Button>
            )}
          </div>
          <p className="decision-review-field-description">{t('profile.session.desc')}</p>
        </div>
      ) : (
        <CustomProfileInspector
          t={t}
          profile={selectedCustom}
          saved={savedById.get(selectedCustom.id) ?? null}
          active={activeProfileId === selectedCustom.id}
          showErrors={showErrors}
          onActivate={() => onActivateProfile(selectedCustom.id)}
          onUpdate={(updater) => onUpdateProfile(selectedCustom.id, updater)}
          onRemove={() => onRemoveProfile(selectedCustom.id)}
        />
      )}
    </section>
  )
}

interface ProfileRowProps {
  t: Translate
  id: string
  name: string
  subtitle: string
  kind: 'session' | 'decision' | 'llm'
  tag: string
  active: boolean
  selected: boolean
  isNew: boolean
  missingKey: boolean
  needsFix: boolean
  deletable: boolean
  onSelect: () => void
  onActivate: () => void
  onRemove?: () => void
}

function ProfileRow({
  t,
  name,
  subtitle,
  kind,
  tag,
  active,
  selected,
  isNew,
  missingKey,
  needsFix,
  deletable,
  onSelect,
  onActivate,
  onRemove,
}: ProfileRowProps) {
  return (
    <div
      role="listitem"
      className="decision-review-profile-row"
      data-active={active || undefined}
      data-selected={selected || undefined}
      data-invalid={needsFix || undefined}
    >
      <button
        type="button"
        role="radio"
        aria-checked={active}
        aria-label={`${t('profile.use')}: ${name}`}
        className="decision-review-profile-radio"
        data-checked={active || undefined}
        onClick={onActivate}
      >
        <span className="decision-review-profile-radio-dot" aria-hidden="true" />
      </button>
      <button type="button" className="decision-review-profile-select" onClick={onSelect}>
        <div className="decision-review-profile-row-top">
          <span className="decision-review-profile-row-name">{name}</span>
          <span className="decision-review-profile-kind-chip" data-kind={kind}>
            {tag}
          </span>
          {active && (
            <span className="decision-review-profile-pill" data-tone="active">
              {t('profile.active')}
            </span>
          )}
          {needsFix && (
            <span className="decision-review-profile-pill" data-tone="error">
              {t('profile.needsFix')}
            </span>
          )}
          {!needsFix && missingKey && (
            <span className="decision-review-profile-pill" data-tone="warn">
              {t('profile.missingKey')}
            </span>
          )}
          {isNew && (
            <span className="decision-review-profile-pill" data-tone="new">
              {t('profile.unsaved')}
            </span>
          )}
        </div>
        <div className="decision-review-profile-row-sub">{subtitle}</div>
      </button>
      <div className="decision-review-profile-row-actions">
        {!active && (
          <Button variant="ghost" size="sm" onClick={onActivate} className="decision-review-profile-use-btn">
            {t('profile.use')}
          </Button>
        )}
        {deletable && onRemove && (
          <Button
            variant="ghost"
            size="sm"
            onClick={onRemove}
            aria-label={t('profile.remove.named', { name })}
            className="decision-review-rule-remove"
          >
            {t('profile.remove')}
          </Button>
        )}
      </div>
    </div>
  )
}

interface CustomProfileInspectorProps {
  t: Translate
  profile: DraftCustomProfile
  saved: PublicCustomProfile | null
  active: boolean
  showErrors: boolean
  onActivate: () => void
  onUpdate: (updater: (prev: DraftCustomProfile) => DraftCustomProfile) => void
  onRemove: () => void
}

function CustomProfileInspector({
  t,
  profile,
  saved,
  active,
  showErrors,
  onActivate,
  onUpdate,
  onRemove,
}: CustomProfileInspectorProps) {
  const validation = validateDraftProfile(profile)
  const keyStatus = profile.clearApiKey ? t('apikey.clear.pending') : profile.hasApiKey ? t('apikey.saved') : ''
  const authHint =
    profile.protocol === 'google-decisions' ? t('profile.apikey.hint.google') : t('profile.apikey.hint.bearer')
  const defaults = PROTOCOL_DEFAULTS[profile.protocol]
  const nameError =
    showErrors && validation.nameInvalid ? t('profile.name.error', { max: PROFILE_NAME_MAX_LENGTH }) : null
  const endpointError = showErrors && validation.endpointInvalid ? t('profile.endpoint.error') : null
  const modelError = showErrors && validation.modelInvalid ? t('profile.model.error') : null
  const savedThresholds =
    saved?.kind === 'decision'
      ? {
          tConf: saved.tConf,
          tHighPred: saved.tHighPred,
          tMedPred: saved.tMedPred,
          tStrongPred: saved.tStrongPred,
          tAuth: saved.tAuth,
        }
      : THRESHOLD_DEFAULTS

  return (
    <div className="decision-review-subpanel decision-review-profile-inspector">
      <div className="decision-review-profile-inspector-head">
        <div className="decision-review-profile-inspector-title">
          <h3>{profile.name.trim() || profile.id}</h3>
          <span className="decision-review-profile-kind-chip" data-kind={profile.kind}>
            {formatKindLabel(t, profile.kind)} · {formatProtocolLabel(t, profile.protocol)}
          </span>
        </div>
        <div className="decision-review-profile-inspector-actions">
          {active ? (
            <span className="decision-review-profile-pill" data-tone="active">
              {t('profile.active')}
            </span>
          ) : (
            <Button variant="outline" size="sm" onClick={onActivate}>
              {t('profile.use')}
            </Button>
          )}
          <Button
            variant="ghost"
            size="sm"
            onClick={onRemove}
            aria-label={t('profile.remove.named', { name: profile.name.trim() || profile.id })}
            className="decision-review-rule-remove"
          >
            {t('profile.remove')}
          </Button>
        </div>
      </div>

      <SettingField label={t('profile.name.label')} error={nameError}>
        {(control) => (
          <Input
            {...control}
            type="text"
            value={profile.name}
            placeholder={t('profile.name.placeholder')}
            aria-invalid={nameError ? true : undefined}
            className="decision-review-profile-name-input"
            onValueChange={(value) => onUpdate((prev) => ({ ...prev, name: value }))}
          />
        )}
      </SettingField>

      {profile.kind === 'decision' ? (
        <ChoiceField<DecisionProtocol>
          label={t('profile.protocol.label')}
          hint={t('profile.protocol.decisionHint')}
          value={profile.protocol}
          items={DECISION_PROTOCOLS.map((protocol) => ({
            value: protocol,
            label: formatProtocolLabel(t, protocol),
          }))}
          onChange={(nextProtocol) =>
            onUpdate((prev) => (prev.kind === 'decision' ? switchDecisionProtocol(prev, nextProtocol) : prev))
          }
        />
      ) : (
        <div className="decision-review-field">
          <span className="decision-review-field-label">{t('profile.protocol.label')}</span>
          <div className="decision-review-profile-protocol-static">
            <span className="decision-review-profile-kind-chip" data-kind="llm">
              {formatProtocolLabel(t, profile.protocol)}
            </span>
          </div>
          <p className="decision-review-field-description">{t('profile.protocol.llmHint')}</p>
        </div>
      )}

      <SettingField label={t('profile.endpoint.label')} error={endpointError}>
        {(control) => (
          <Input
            {...control}
            type="text"
            inputMode="url"
            value={profile.endpoint}
            placeholder={defaults.endpoint}
            aria-invalid={endpointError ? true : undefined}
            className="decision-review-profile-endpoint-input"
            onValueChange={(value) => onUpdate((prev) => ({ ...prev, endpoint: value }))}
          />
        )}
      </SettingField>

      <SettingField label={t('apikey.label')} hint={[keyStatus, authHint].filter(Boolean).join(' ')}>
        {(control) => (
          <div className="decision-review-apikey-row">
            <PasswordInput
              {...control}
              autoComplete="new-password"
              value={profile.apiKeyInput}
              placeholder={profile.hasApiKey && !profile.clearApiKey ? t('apikey.placeholder') : undefined}
              onValueChange={(next) => onUpdate((prev) => ({ ...prev, apiKeyInput: next }))}
              disabled={profile.clearApiKey}
              showLabel={t('apikey.show')}
              hideLabel={t('apikey.hide')}
              className="decision-review-apikey-input"
            />
            {profile.hasApiKey && (
              <Button
                variant={profile.clearApiKey ? 'outline' : 'destructive'}
                className="decision-review-apikey-clear"
                onClick={() =>
                  onUpdate((prev) => ({
                    ...prev,
                    apiKeyInput: '',
                    clearApiKey: !prev.clearApiKey,
                  }))
                }
              >
                {t(profile.clearApiKey ? 'apikey.clear.undo' : 'apikey.clear')}
              </Button>
            )}
          </div>
        )}
      </SettingField>

      <SettingField label={t('profile.model.label')} error={modelError}>
        {(control) => (
          <Input
            {...control}
            type="text"
            value={profile.model}
            placeholder={defaults.model}
            aria-invalid={modelError ? true : undefined}
            className="decision-review-profile-model-input"
            onValueChange={(value) => onUpdate((prev) => ({ ...prev, model: value }))}
          />
        )}
      </SettingField>

      {profile.kind === 'llm' ? (
        <SettingField label={t('profile.reasoning.label')} hint={t('profile.reasoning.hint')}>
          {(control) => (
            <SelectField<ReasoningEffort>
              id={control.id}
              value={profile.reasoningEffort}
              items={REASONING_EFFORTS.map((effort) => ({
                value: effort,
                label: t(`profile.reasoning.${effort}`),
              }))}
              onChange={(effort) =>
                onUpdate((prev): DraftLlmProfile =>
                  prev.kind === 'llm' ? { ...prev, reasoningEffort: effort } : (prev as unknown as DraftLlmProfile),
                )
              }
            />
          )}
        </SettingField>
      ) : (
        <div className="decision-review-profile-thresholds-wrap">
          <ThresholdEditor
            t={t}
            values={profile}
            parsedValues={validation.parsedThresholds}
            savedValues={savedThresholds}
            onChange={(field: Threshold, value: number | string) =>
              onUpdate((prev): DraftDecisionProfile =>
                prev.kind === 'decision' ? { ...prev, [field]: value } : (prev as unknown as DraftDecisionProfile),
              )
            }
            showErrors={showErrors}
          />
        </div>
      )}
    </div>
  )
}

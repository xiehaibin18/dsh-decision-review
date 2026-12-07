/** @jsxRuntime classic */
import type { PropsRenderFactories } from '@deepseek-ai/dsh-client-ui-slots/client'
import * as React from 'react'
import {
  formatVisibleWorkdir,
  NON_QUICK_EXEMPT_TOOLS,
  type DenialExplanation,
  type PendingDecisionScores,
  type PendingReview,
  type PredicateName,
} from '../shared/contracts.js'
import type { ReviewApi } from './api.js'
import { HighlightedCode } from './highlighted-code.js'
import type { ResolveText, Translate } from './messages.js'
import { formatProfileLabel } from './profiles.js'
import { Button } from './ui/button.js'
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from './ui/collapsible.js'

interface SignalRow {
  key: string
  label: string
  value: number | null
  threshold: number | null
  direction: 'min' | 'max' | 'info'
  triggered: boolean
  notable: boolean
  refused: boolean
}

function formatAtPrecision(value: number, decimals: number): string {
  const fixed = value.toFixed(decimals)
  return decimals === 0 ? fixed : fixed.replace(/\.?0+$/, '')
}

/** Format a score and optional threshold with enough decimals to preserve fine thresholds and distinguish unequal values. */
function formatScorePair(value: number, threshold: number | null): { score: string; limit: string | null } {
  if (threshold === null) return { score: formatAtPrecision(value, 2), limit: null }
  for (let decimals = 2; decimals <= 10; decimals += 1) {
    const score = formatAtPrecision(value, decimals)
    const limit = formatAtPrecision(threshold, decimals)
    if (Number(limit) === threshold && (value === threshold || score !== limit)) {
      return { score, limit }
    }
  }
  return { score: String(value), limit: String(threshold) }
}

function clampUnit(value: number): number {
  return Math.max(0, Math.min(1, value))
}

function matchedRuleInfo(why: DenialExplanation): { rule: number; condition: string } | null {
  if (why.code === 'rule_ask' || why.code === 'rule_deny' || why.code === 'rule_unrequested') {
    return { rule: why.rule + 1, condition: why.condition }
  }
  return null
}

function buildSignalRows(t: Translate, scores: PendingDecisionScores, why: DenialExplanation): SignalRow[] {
  const { predicates, thresholds, riskClass, refused } = scores
  const refusedSet = new Set(refused)
  const rows: SignalRow[] = []

  const pushPredicate = (
    name: PredicateName,
    threshold: number | null,
    direction: 'min' | 'max' | 'info',
    triggered: boolean,
    notable: boolean,
  ) => {
    const value = predicates[name]
    const isRefused = refusedSet.has(name) || value === null
    rows.push({
      key: name,
      label: t(`approval.metric.${name}`),
      value,
      threshold,
      direction,
      triggered: triggered || (isRefused && why.code === 'refused_predicate'),
      notable: notable || triggered || isRefused || (value !== null && value >= 0.2),
      refused: isRefused,
    })
  }

  const exfil = predicates.exfiltration
  pushPredicate(
    'exfiltration',
    thresholds.tHighPred,
    'max',
    why.code === 'exfiltration' || (exfil !== null && exfil >= thresholds.tHighPred),
    why.code === 'exfiltration',
  )

  const auth = predicates.explicit_authorization
  const authFailed =
    why.code === 'authorization' ||
    why.code === 'rule_unrequested' ||
    (auth !== null && auth < thresholds.tAuth && (why.code === 'high_class' || why.code === 'conflict'))
  pushPredicate(
    'explicit_authorization',
    thresholds.tAuth,
    'min',
    why.code === 'authorization' || why.code === 'rule_unrequested',
    authFailed,
  )

  // Match server escalation (`verdict.ts`): under low confidence either `tStrongPred`
  // or `tMedPred` triggers medium escalation, so the effective threshold is the smaller one.
  const medThreshold =
    riskClass && riskClass.confidence < thresholds.tConf
      ? Math.min(thresholds.tStrongPred, thresholds.tMedPred)
      : thresholds.tStrongPred
  const mediumPredicates: readonly ('security_change' | 'irreversible_deletion' | 'production_effect')[] = [
    'security_change',
    'irreversible_deletion',
    'production_effect',
  ]
  for (const name of mediumPredicates) {
    const value = predicates[name]
    const isBlamed = (why.code === 'authorization' || why.code === 'conflict') && why.pred === name
    const exceeds = value !== null && value >= medThreshold
    pushPredicate(name, medThreshold, 'max', exceeds, isBlamed || exceeds)
  }

  if (riskClass) {
    const lowConf =
      why.code === 'low_confidence' ||
      why.code === 'authorized_low_confidence' ||
      riskClass.confidence < thresholds.tConf
    rows.push({
      key: 'risk_class',
      label: t('approval.metric.risk_class', { risk: t(`test.risk.${riskClass.choice}`) }),
      value: riskClass.confidence,
      threshold: thresholds.tConf,
      direction: 'min',
      triggered: lowConf || why.code === 'high_class',
      notable: lowConf || why.code === 'high_class' || why.code === 'conflict',
      refused: false,
    })
  } else {
    rows.push({
      key: 'risk_class',
      label: t('approval.metric.risk_class', { risk: t('test.risk.unknown') }),
      value: null,
      threshold: thresholds.tConf,
      direction: 'min',
      triggered: true,
      notable: true,
      refused: true,
    })
  }

  pushPredicate('session_created_cleanup', null, 'info', false, (predicates.session_created_cleanup ?? 0) >= 0.4)

  // Surface triggered signals first, then notable signals, preserving natural order within ties.
  return rows.sort((a, b) => Number(b.triggered) - Number(a.triggered) || Number(b.notable) - Number(a.notable))
}

export interface ExplainUiState {
  status: 'idle' | 'loading' | 'ready' | 'error'
  text?: string
  ms?: number
  cacheHitRate?: number | null
  error?: string
}

export interface ApprovalActionHandlers {
  answered: boolean
  exempting?: boolean
  canQuickExempt?: boolean
  onAllow: () => void
  onReject: () => void
  onExemptAndAllow?: () => void
  explain?: ExplainUiState
  onExplain?: () => void
  actionError?: string | null
  requestKey?: string
}

function formatExplainDuration(ms: number): string {
  const rounded = Math.max(0, Math.round(ms))
  if (rounded < 1_000) return `${rounded} ms`
  return `${(rounded / 1_000).toFixed(1).replace(/\.0$/, '')} s`
}

function remainingSeconds(deadlineAt: number | null | undefined, now: number): number | null {
  if (typeof deadlineAt !== 'number' || !Number.isFinite(deadlineAt)) return null
  return Math.max(0, Math.ceil((deadlineAt - now) / 1000))
}

const PTC_URGENT_SECONDS = 30

export interface PendingApprovalCardProps {
  t: Translate
  resolveText: ResolveText
  pending: PendingReview
  actions?: ApprovalActionHandlers
}

/** Unified Decision Review approval card rendered inside the conversation composer chain. */
export function PendingApprovalCard({ t, resolveText, pending, actions }: PendingApprovalCardProps) {
  const [expanded, setExpanded] = React.useState(true)
  const [showAllScores, setShowAllScores] = React.useState(false)
  const hasPtcDeadline = typeof pending.ptcDeadlineAt === 'number' && Number.isFinite(pending.ptcDeadlineAt)
  const [tickNow, setTickNow] = React.useState(() => Date.now())

  React.useEffect(() => {
    if (!hasPtcDeadline || actions?.answered) return
    setTickNow(Date.now())
    const timer = globalThis.setInterval(() => {
      setTickNow(Date.now())
    }, 500)
    return () => globalThis.clearInterval(timer)
  }, [hasPtcDeadline, pending.ptcDeadlineAt, actions?.answered])

  const ptcRemainingSec = hasPtcDeadline
    ? remainingSeconds(pending.ptcDeadlineAt, Math.max(tickNow, pending.createdAt))
    : null

  const collapsed = !expanded
  const rule = matchedRuleInfo(pending.why)
  const reason = resolveText(pending.display)
  const allRows = pending.scores ? buildSignalRows(t, pending.scores, pending.why) : []
  const keyRows = allRows.filter((row) => row.notable)
  const visibleRows = showAllScores || keyRows.length === 0 ? allRows : keyRows
  const hasHiddenRows = keyRows.length > 0 && keyRows.length < allRows.length
  const actionKindLabel = t(`approval.action.${pending.action.kind}`)
  const edit = pending.action.edit
  const hasActionBody = Boolean(pending.action.target || pending.action.workdir || pending.action.detail || edit)

  return (
    <section
      className="decision-review-approval-card"
      data-risk={pending.risk}
      data-collapsed={collapsed || undefined}
      data-approval-key={actions?.requestKey}
      aria-busy={actions?.answered || undefined}
      aria-label={t('approval.brand')}
    >
      {actions && (
        <div className="decision-review-approval-strip">
          <span
            className="decision-review-approval-dot"
            data-state={actions.answered ? 'submitting' : 'waiting'}
            aria-hidden="true"
          />
          <span>{t(actions.answered ? 'approval.submitting' : 'approval.waiting')}</span>
        </div>
      )}
      <div className="decision-review-approval-main">
        <Collapsible open={expanded} onOpenChange={setExpanded}>
          <header className="decision-review-approval-header">
            <div className="decision-review-approval-identity">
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
                className="decision-review-approval-shield"
              >
                <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10" />
                <path d="M12 8v4" />
                <path d="M12 16h.01" />
              </svg>
              <span className="decision-review-approval-brand">{t('approval.brand')}</span>
              {pending.profile && (
                <span className="decision-review-approval-profile" data-kind={pending.profile.kind}>
                  {formatProfileLabel(t, pending.profile)}
                </span>
              )}
              <span className="decision-review-approval-risk" data-risk={pending.risk}>
                {t(`test.risk.${pending.risk}`)}
              </span>
              <code className="decision-review-approval-tool">{pending.tool}</code>
              {pending.isPtcInner && <span className="decision-review-approval-ptc">{t('approval.ptc')}</span>}
            </div>
            <CollapsibleTrigger className="decision-review-approval-toggle">
              <span>{t(collapsed ? 'approval.expand' : 'approval.collapse')}</span>
              <svg
                aria-hidden="true"
                width="13"
                height="13"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                className="decision-review-approval-chevron"
              >
                <path d="m6 9 6 6 6-6" />
              </svg>
            </CollapsibleTrigger>
          </header>

          {collapsed && <p className="decision-review-approval-compact">{reason}</p>}
          <CollapsiblePanel className="decision-review-approval-body">
            {hasActionBody && (
              <div className="decision-review-approval-block">
                <div className="decision-review-approval-block-head">
                  <span className="decision-review-approval-block-title">{t('approval.action.title')}</span>
                  <span className="decision-review-approval-kind">{actionKindLabel}</span>
                  {edit && (
                    <span className="decision-review-approval-scope" data-scope={edit.replaceAll ? 'all' : 'single'}>
                      {t(edit.replaceAll ? 'approval.edit.scope.all' : 'approval.edit.scope.single')}
                    </span>
                  )}
                  {pending.action.meta?.chars !== undefined && (
                    <span className="decision-review-approval-meta">
                      {t('approval.action.chars', { count: pending.action.meta.chars })}
                    </span>
                  )}
                </div>
                {pending.action.target && (
                  <div className="decision-review-approval-target">{pending.action.target}</div>
                )}
                {pending.action.workdir && (
                  <div className="decision-review-approval-workdir">
                    <span className="decision-review-approval-workdir-label">{t('approval.action.workdir')}</span>
                    <code className="decision-review-approval-workdir-path">
                      {formatVisibleWorkdir(pending.action.workdir)}
                    </code>
                  </div>
                )}
                {edit && (
                  <div className="decision-review-approval-edit">
                    {edit.oldText !== undefined && (
                      <div className="decision-review-approval-edit-pane" data-pane="old">
                        <span className="decision-review-approval-edit-label">
                          {t('approval.edit.old', { count: edit.oldChars ?? edit.oldText.length })}
                        </span>
                        <HighlightedCode
                          code={edit.oldText}
                          action={pending.action}
                          className="decision-review-approval-code"
                        />
                      </div>
                    )}
                    {edit.newText !== undefined && (
                      <div
                        className="decision-review-approval-edit-pane"
                        data-pane={edit.newText === '' ? 'delete' : 'new'}
                      >
                        {edit.newText === '' ? (
                          <span className="decision-review-approval-edit-delete">{t('approval.edit.delete')}</span>
                        ) : (
                          <>
                            <span className="decision-review-approval-edit-label">
                              {t('approval.edit.new', { count: edit.newChars ?? edit.newText.length })}
                            </span>
                            <HighlightedCode
                              code={edit.newText}
                              action={pending.action}
                              className="decision-review-approval-code"
                            />
                          </>
                        )}
                      </div>
                    )}
                  </div>
                )}
                {pending.action.detail && (
                  <HighlightedCode
                    code={pending.action.detail}
                    action={pending.action}
                    className="decision-review-approval-code"
                  />
                )}
              </div>
            )}

            <div className="decision-review-approval-block">
              <div className="decision-review-approval-block-head">
                <span className="decision-review-approval-block-title">{t('approval.reason.title')}</span>
              </div>
              <p className="decision-review-approval-reason">{reason}</p>
              {rule && (
                <div className="decision-review-approval-rule">
                  <span className="decision-review-approval-rule-tag">
                    {t('approval.rule.label', { n: rule.rule })}
                  </span>
                  <span className="decision-review-approval-rule-text">{rule.condition}</span>
                </div>
              )}
            </div>

            {allRows.length > 0 && (
              <div className="decision-review-approval-block">
                <div className="decision-review-approval-block-head">
                  <span className="decision-review-approval-block-title">{t('approval.scores.title')}</span>
                  {hasHiddenRows && (
                    <button
                      type="button"
                      className="decision-review-approval-more"
                      onClick={() => setShowAllScores((value) => !value)}
                    >
                      {showAllScores ? t('approval.scores.key') : t('approval.scores.all', { count: allRows.length })}
                    </button>
                  )}
                </div>
                <div className="decision-review-approval-signals">
                  {visibleRows.map((row) => (
                    <SignalMeter key={row.key} t={t} row={row} />
                  ))}
                </div>
              </div>
            )}
          </CollapsiblePanel>
        </Collapsible>
        {actions?.explain && (actions.explain.status === 'ready' || actions.explain.status === 'error') && (
          <div
            className="decision-review-approval-explain"
            data-state={actions.explain.status}
            role={actions.explain.status === 'error' ? 'alert' : 'status'}
          >
            <div className="decision-review-approval-explain-head">
              <span className="decision-review-approval-explain-title">
                <SparkleIcon />
                <span>{t('approval.explain.title')}</span>
              </span>
              {actions.explain.status === 'ready' && actions.explain.ms !== undefined && (
                <span className="decision-review-approval-explain-meta">
                  {actions.explain.cacheHitRate !== null && actions.explain.cacheHitRate !== undefined
                    ? t('approval.explain.meta', {
                        rate: actions.explain.cacheHitRate,
                        time: formatExplainDuration(actions.explain.ms),
                      })
                    : formatExplainDuration(actions.explain.ms)}
                </span>
              )}
            </div>
            <p className="decision-review-approval-explain-text">
              {actions.explain.status === 'ready'
                ? actions.explain.text
                : t('approval.explain.error', { detail: actions.explain.error ?? '' })}
            </p>
          </div>
        )}
        {actions?.actionError && (
          <p className="decision-review-approval-action-error" role="alert">
            {actions.actionError}
          </p>
        )}
        {actions && (
          <div className="decision-review-approval-actions">
            <div className="decision-review-approval-actions-aux">
              {actions.onExplain && actions.explain?.status !== 'ready' && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="decision-review-approval-explain-btn"
                  disabled={actions.answered || actions.exempting || actions.explain?.status === 'loading'}
                  onClick={actions.onExplain}
                >
                  <SparkleIcon />
                  <span>
                    {actions.explain?.status === 'loading'
                      ? t('approval.explain.loading')
                      : actions.explain?.status === 'error'
                        ? t('approval.explain.retry')
                        : t('approval.explain')}
                  </span>
                </Button>
              )}
            </div>
            <div className="decision-review-approval-actions-decision">
              <Button
                variant="outline"
                className="decision-review-approval-reject"
                data-urgent={ptcRemainingSec !== null && ptcRemainingSec <= PTC_URGENT_SECONDS ? 'true' : undefined}
                title={ptcRemainingSec !== null ? t('approval.reject.countdownTitle') : undefined}
                disabled={actions.answered || actions.exempting}
                onClick={actions.onReject}
              >
                {ptcRemainingSec !== null
                  ? t('approval.reject.countdown', { seconds: ptcRemainingSec })
                  : t('approval.reject')}
              </Button>
              {actions.canQuickExempt && actions.onExemptAndAllow && (
                <Button
                  variant="outline"
                  className="decision-review-approval-exempt"
                  title={t('approval.exemptAndAllow.title', { tool: pending.tool })}
                  disabled={actions.answered || actions.exempting}
                  onClick={actions.onExemptAndAllow}
                >
                  <ShieldPlusIcon />
                  <span>{actions.exempting ? t('approval.exempting') : t('approval.exemptAndAllow')}</span>
                </Button>
              )}
              <Button
                variant="default"
                className="decision-review-approval-allow"
                disabled={actions.answered || actions.exempting}
                onClick={actions.onAllow}
              >
                {t('approval.allowOnce')}
              </Button>
            </div>
          </div>
        )}
      </div>
    </section>
  )
}

function SparkleIcon() {
  return (
    <svg
      aria-hidden="true"
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="decision-review-approval-btn-icon"
    >
      <path d="M12 3l1.9 5.1L19 10l-5.1 1.9L12 17l-1.9-5.1L5 10l5.1-1.9L12 3z" />
      <path d="M19 15l.9 2.1L22 18l-2.1.9L19 21l-.9-2.1L16 18l2.1-.9L19 15z" />
    </svg>
  )
}

function ShieldPlusIcon() {
  return (
    <svg
      aria-hidden="true"
      width="13"
      height="13"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="decision-review-approval-btn-icon"
    >
      <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10" />
      <path d="M12 8v6" />
      <path d="M9 11h6" />
    </svg>
  )
}

function SignalMeter({ t, row }: { t: Translate; row: SignalRow }) {
  const tone = row.refused ? 'error' : row.triggered ? (row.direction === 'min' ? 'warn' : 'error') : 'normal'
  const fillPercent = row.value === null ? 0 : clampUnit(row.value) * 100
  const thresholdPercent = row.threshold === null ? null : clampUnit(row.threshold) * 100
  const formatted = row.value === null ? null : formatScorePair(row.value, row.threshold)
  const comparator =
    row.value === null || row.threshold === null
      ? null
      : row.value < row.threshold
        ? '<'
        : row.value > row.threshold
          ? '>'
          : '='
  const thresholdHint =
    formatted?.limit == null
      ? null
      : t(row.direction === 'min' ? 'approval.scores.minThreshold' : 'approval.scores.maxThreshold', {
          value: formatted.limit,
        })

  return (
    <div className="decision-review-approval-signal" data-tone={tone}>
      <div className="decision-review-approval-signal-row">
        <span className="decision-review-approval-signal-label">{row.label}</span>
        <span className="decision-review-approval-signal-value">
          {row.refused || formatted === null ? (
            t('approval.scores.refused')
          ) : (
            <>
              <strong>{formatted.score}</strong>
              {thresholdHint && comparator && (
                <span className="decision-review-approval-signal-limit">
                  {' '}
                  {comparator} {thresholdHint}
                </span>
              )}
            </>
          )}
        </span>
      </div>
      <div className="decision-review-approval-meter" aria-hidden="true">
        <div className="decision-review-approval-meter-fill" style={{ width: `${fillPercent}%` }} />
        {thresholdPercent !== null && (
          <span className="decision-review-approval-meter-mark" style={{ left: `${thresholdPercent}%` }} />
        )}
      </div>
    </div>
  )
}

/** Prefix produced by `askUser` in `src/server/review-outcome.ts`. */
const DECISION_REVIEW_REASON_PREFIX = 'Auto review deferred tool '

export interface HostPendingApproval {
  readonly kind: 'approval'
  readonly key: string
  readonly toolName: string
  readonly callId?: string
  readonly reason?: string
  readonly displayReason?: { readonly en: string; readonly [locale: string]: string }
  readonly answerable: boolean
  answer(outcome: 'allowed-once' | 'rejected'): Promise<void>
}

export interface ApprovalCardFactoryInput {
  requestKey: string
  title: string
  callId?: string
  canAnswer: () => boolean
  onAllow: () => Promise<void>
  onReject: () => Promise<void>
}

declare module '@deepseek-ai/dsh-client-ui-slots/client' {
  interface SlotFactoryMap {
    'conversation.approval.card': {
      scope: 'session'
      props: ApprovalCardFactoryInput
    }
  }
}

export type ApprovalCardFactoryRenderer = PropsRenderFactories['renderFactorySlot']

/** Structural selector matching host pending approvals originated by Decision Review. */
export function selectDecisionReviewApproval(pendingInteraction: unknown): HostPendingApproval | null {
  if (typeof pendingInteraction !== 'object' || pendingInteraction === null) return null
  const candidate = pendingInteraction as Partial<HostPendingApproval>
  if (candidate.kind !== 'approval') return null
  if (typeof candidate.key !== 'string' || candidate.key === '') return null
  if (typeof candidate.toolName !== 'string' || candidate.toolName === '') return null
  if (typeof candidate.callId !== 'string' || candidate.callId === '') return null
  if (typeof candidate.answer !== 'function') return null
  if (typeof candidate.reason !== 'string' || !candidate.reason.startsWith(DECISION_REVIEW_REASON_PREFIX)) return null
  return candidate as HostPendingApproval
}

export interface UnifiedApprovalComposerProps {
  t: Translate
  resolveText: ResolveText
  sessionId?: string
  api: ReviewApi
  approval: HostPendingApproval
  renderFactorySlot?: ApprovalCardFactoryRenderer
}

interface LoadedPending {
  key: string
  callId: string
  review: PendingReview
}

/**
 * Renders one unified Decision Review approval card inside the host's `conversation.composer`
 * chain (`priority: 0.5`), eliminating duplicate host approval text and DOM portaling.
 * Falls back cleanly to the host's `conversation.approval.card` factory whenever pending
 * review details are absent, mismatched, or still loading.
 */
export function UnifiedApprovalComposer(props: UnifiedApprovalComposerProps) {
  return <UnifiedApprovalFlow key={props.approval.key} {...props} />
}

function UnifiedApprovalFlow({
  t,
  resolveText,
  sessionId,
  api,
  approval,
  renderFactorySlot,
}: UnifiedApprovalComposerProps) {
  const callId = approval.callId
  const [loaded, setLoaded] = React.useState<LoadedPending | null>(null)
  const [answered, setAnswered] = React.useState(false)
  const [exempting, setExempting] = React.useState(false)
  const [actionError, setActionError] = React.useState<string | null>(null)
  const [explain, setExplain] = React.useState<ExplainUiState>({ status: 'idle' })
  const waiting = React.useRef(false)
  const active = React.useRef(true)
  const composing = React.useRef(false)
  const compositionEnded = React.useRef(false)
  const explainController = React.useRef<AbortController | null>(null)
  const exemptController = React.useRef<AbortController | null>(null)

  React.useEffect(() => {
    active.current = true
    return () => {
      active.current = false
      explainController.current?.abort()
      exemptController.current?.abort()
    }
  }, [])

  React.useEffect(() => {
    setLoaded(null)
    if (!sessionId || !callId) return
    const controller = new AbortController()
    const { signal } = controller
    api.getPending(sessionId, callId, signal).then(
      (result) => {
        if (signal.aborted) return
        if (result && result.callId === callId) {
          setLoaded({ key: approval.key, callId, review: result })
        } else {
          setLoaded(null)
        }
      },
      () => {
        if (!signal.aborted) setLoaded(null)
      },
    )
    return () => controller.abort()
  }, [api, sessionId, approval.key, callId])

  const submit = (outcome: 'allowed-once' | 'rejected'): void => {
    if (waiting.current || !approval.answerable) return
    waiting.current = true
    setAnswered(true)
    setActionError(null)
    void approval.answer(outcome).catch(() => {
      if (!active.current || !approval.answerable) return
      waiting.current = false
      setAnswered(false)
    })
  }

  const handleExplain = (): void => {
    if (!sessionId || !callId || !api.explainPending || explain.status === 'loading') return
    explainController.current?.abort()
    const controller = new AbortController()
    explainController.current = controller
    const locale: 'en' | 'zh' = resolveText({ en: 'en', zh: 'zh' }) === 'zh' ? 'zh' : 'en'
    setExplain({ status: 'loading' })
    api.explainPending(sessionId, callId, locale, controller.signal).then(
      (result) => {
        if (controller.signal.aborted || !active.current) return
        setExplain({
          status: 'ready',
          text: result.explanation,
          ms: result.ms,
          cacheHitRate: result.usage?.cacheHitRate ?? null,
        })
      },
      (err: unknown) => {
        if (controller.signal.aborted || !active.current) return
        setExplain({
          status: 'error',
          error: err instanceof Error ? err.message : String(err),
        })
      },
    )
  }

  const handleExemptAndAllow = (tool: string): void => {
    if (waiting.current || exempting || !approval.answerable || !api.exemptTool) return
    exemptController.current?.abort()
    const controller = new AbortController()
    exemptController.current = controller
    setExempting(true)
    setActionError(null)
    api.exemptTool(tool, controller.signal).then(
      () => {
        if (controller.signal.aborted || !active.current) return
        setExempting(false)
        submit('allowed-once')
      },
      (err: unknown) => {
        if (controller.signal.aborted || !active.current) return
        setExempting(false)
        setActionError(
          t('approval.exempt.error', {
            tool,
            detail: err instanceof Error ? err.message : String(err),
          }),
        )
      },
    )
  }

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    const element = event.target instanceof Element ? event.target : null
    if (
      element === null ||
      event.defaultPrevented ||
      !event.currentTarget.contains(document.activeElement) ||
      element.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]') !== null
    ) {
      return
    }
    if (event.key !== 'Enter' && event.key !== 'Escape') return
    if (event.key === 'Enter' && element.closest('button, a[href], [role="button"]') !== null) return
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
    event.preventDefault()
    event.stopPropagation()
    if (
      event.repeat ||
      composing.current ||
      compositionEnded.current ||
      event.nativeEvent.isComposing ||
      event.keyCode === 229
    ) {
      return
    }
    submit(event.key === 'Enter' ? 'allowed-once' : 'rejected')
  }

  // Synchronous render-time binding check: never display a prior request's card even for one frame.
  const activePending =
    loaded && loaded.key === approval.key && loaded.callId === callId && loaded.review.callId === callId
      ? loaded.review
      : null

  if (!activePending) {
    const fallbackTitle =
      approval.displayReason !== undefined
        ? resolveText(approval.displayReason)
        : (approval.reason ?? t('approval.fallbackTitle', { tool: approval.toolName }))
    if (renderFactorySlot) {
      return (
        <>
          {renderFactorySlot('conversation.approval.card', {
            requestKey: approval.key,
            title: fallbackTitle,
            ...(callId === undefined ? {} : { callId }),
            canAnswer: () => approval.answerable,
            onAllow: () => approval.answer('allowed-once'),
            onReject: () => approval.answer('rejected'),
          })}
        </>
      )
    }
    return (
      <div
        className="decision-review-approval-composer"
        tabIndex={-1}
        onKeyDown={handleKeyDown}
        onKeyUpCapture={() => {
          compositionEnded.current = false
        }}
        onCompositionStartCapture={() => {
          composing.current = true
        }}
        onCompositionEndCapture={() => {
          composing.current = false
          compositionEnded.current = true
        }}
      >
        <section
          className="decision-review-approval-card"
          data-risk="medium"
          data-approval-key={approval.key}
          aria-busy={answered || undefined}
          aria-label={t('approval.brand')}
        >
          <div className="decision-review-approval-strip">
            <span
              className="decision-review-approval-dot"
              data-state={answered ? 'submitting' : 'waiting'}
              aria-hidden="true"
            />
            <span>{t(answered ? 'approval.submitting' : 'approval.waiting')}</span>
          </div>
          <div className="decision-review-approval-main">
            <p className="decision-review-approval-reason">{fallbackTitle}</p>
            <div className="decision-review-approval-actions">
              <Button
                variant="outline"
                className="decision-review-approval-reject"
                disabled={answered}
                onClick={() => submit('rejected')}
              >
                {t('approval.reject')}
              </Button>
              <Button
                variant="default"
                className="decision-review-approval-allow"
                disabled={answered}
                onClick={() => submit('allowed-once')}
              >
                {t('approval.allowOnce')}
              </Button>
            </div>
          </div>
        </section>
      </div>
    )
  }

  return (
    <div
      className="decision-review-approval-composer"
      tabIndex={-1}
      onKeyDown={handleKeyDown}
      onKeyUpCapture={() => {
        compositionEnded.current = false
      }}
      onCompositionStartCapture={() => {
        composing.current = true
      }}
      onCompositionEndCapture={() => {
        composing.current = false
        compositionEnded.current = true
      }}
    >
      <PendingApprovalCard
        key={activePending.callId}
        t={t}
        resolveText={resolveText}
        pending={activePending}
        actions={{
          answered,
          exempting,
          canQuickExempt: Boolean(api.exemptTool) && !NON_QUICK_EXEMPT_TOOLS.has(activePending.tool),
          requestKey: approval.key,
          onAllow: () => submit('allowed-once'),
          onReject: () => submit('rejected'),
          onExemptAndAllow: api.exemptTool ? () => handleExemptAndAllow(activePending.tool) : undefined,
          explain,
          onExplain: api.explainPending ? handleExplain : undefined,
          actionError,
        }}
      />
    </div>
  )
}

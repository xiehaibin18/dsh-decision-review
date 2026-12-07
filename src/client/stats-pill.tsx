/** @jsxRuntime classic */
import * as React from 'react'
import type { ReviewStats } from '../shared/contracts.js'
import type { ReviewApi } from './api.js'
import type { Translate } from './messages.js'
import { formatKindLabel, formatProfileLabel } from './profiles.js'
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from './ui/popover.js'

interface PillProps {
  t: Translate
  sessionId?: string
  api: ReviewApi
}

/** Shows the current session's cumulative review count and pass rate. */
export function ApprovalStatsPill({ t, sessionId, api }: PillProps) {
  const [reading, setReading] = React.useState({ api, sessionId, stats: null as ReviewStats | null })

  React.useEffect(() => {
    if (!sessionId) {
      console.info('[decision-review] dock pill: no sessionId prop')
      return
    }
    const controller = new AbortController()
    const { signal } = controller
    let warned = false
    let inFlight = false

    const tick = async () => {
      if (document.hidden || inFlight) return
      inFlight = true
      try {
        const stats = await api.getStats(sessionId, signal)
        if (!signal.aborted && (stats === null || typeof stats.reviewed === 'number')) {
          setReading({ api, sessionId, stats })
        }
      } catch (err) {
        if (!signal.aborted && !warned) {
          warned = true
          console.warn('[decision-review] dock pill fetch failed:', err)
        }
      } finally {
        inFlight = false
      }
    }

    void tick()
    const timer = setInterval(tick, 4000)
    return () => {
      clearInterval(timer)
      controller.abort()
    }
  }, [sessionId, api])

  if (reading.api !== api || reading.sessionId !== sessionId) {
    setReading({ api, sessionId, stats: null })
    return null
  }
  const { stats } = reading
  if (!stats) return null
  return <StatsDetails t={t} stats={stats} />
}

function formatTokenCount(count: number): string {
  const n = Math.max(0, Math.round(count))
  if (n < 1_000) return String(n)
  if (n < 999_950) return `${(n / 1_000).toFixed(1).replace(/\.0$/, '')}k`
  if (n < 999_950_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`
  return `${(n / 1_000_000_000).toFixed(1).replace(/\.0$/, '')}B`
}

function exactTokenTitle(count: number): string | undefined {
  const n = Math.max(0, Math.round(count))
  return n >= 1_000 ? n.toLocaleString('en-US') : undefined
}

function formatDurationMs(ms: number): string {
  const n = Math.max(0, Math.round(ms))
  if (n < 1_000) return `${n} ms`
  if (n < 59_950) return `${(n / 1_000).toFixed(1).replace(/\.0$/, '')} s`
  const totalSeconds = Math.round(n / 1_000)
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  if (minutes < 60) return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`
  const hours = Math.floor(minutes / 60)
  const remMinutes = minutes % 60
  return remMinutes > 0 ? `${hours}h ${remMinutes}m` : `${hours}h`
}

function exactDurationTitle(ms: number): string | undefined {
  const n = Math.max(0, Math.round(ms))
  return n >= 1_000 ? `${n.toLocaleString('en-US')} ms` : undefined
}

function StatsDetails({ t, stats }: { t: Translate; stats: ReviewStats }) {
  const [container, setContainer] = React.useState<HTMLSpanElement | null>(null)
  const label =
    stats.passRate === null
      ? t('pill.label.unavailable', { n: stats.reviewed })
      : t('pill.label', { n: stats.reviewed, p: stats.passRate })
  const metrics = [
    [t('pill.rate'), stats.passRate === null ? t('pill.unavailable') : stats.passRate + '%'],
    [t('pill.allowed'), stats.autoAllowed],
    [t('pill.asked'), stats.asked],
    [t('pill.blocked'), stats.finalDenied],
    [t('pill.failed'), stats.failed],
  ] as const
  const usage = stats.usage ?? null
  const totalTokens = usage ? usage.inputTokens + usage.outputTokens : 0
  const totalTokensText = usage ? formatTokenCount(totalTokens) : ''
  const usageMetrics = usage
    ? ([
        [
          t('pill.usage.cacheRate'),
          usage.cacheHitRate === null ? t('pill.unavailable') : usage.cacheHitRate + '%',
          undefined,
        ],
        [t('pill.usage.input'), formatTokenCount(usage.inputTokens), exactTokenTitle(usage.inputTokens)],
        [t('pill.usage.cacheRead'), formatTokenCount(usage.cachedTokens), exactTokenTitle(usage.cachedTokens)],
        [t('pill.usage.cacheWrite'), formatTokenCount(usage.cacheWriteTokens), exactTokenTitle(usage.cacheWriteTokens)],
        [t('pill.usage.output'), formatTokenCount(usage.outputTokens), exactTokenTitle(usage.outputTokens)],
      ] as const)
    : null
  const latency = stats.latency ?? null
  const totalLatencyText = latency ? formatDurationMs(latency.totalMs) : ''
  const latencyMetrics = latency
    ? ([
        [t('pill.latency.avg'), formatDurationMs(latency.avgMs), exactDurationTitle(latency.avgMs)],
        [t('pill.latency.p95'), formatDurationMs(latency.p95Ms), exactDurationTitle(latency.p95Ms)],
        [t('pill.latency.last'), formatDurationMs(latency.lastMs), exactDurationTitle(latency.lastMs)],
      ] as const)
    : null
  const activeProfile = stats.activeProfile ?? null
  const activeProfileLabel = activeProfile ? formatProfileLabel(t, activeProfile) : null
  const activeProfileKindLabel = activeProfile ? formatKindLabel(t, activeProfile.kind) : null
  return (
    <span className="decision-review-stats" ref={setContainer}>
      <Popover>
        <PopoverTrigger className="decision-review-stats-trigger">
          <StatsIcon />
          <span className="decision-review-stats-label">{label}</span>
        </PopoverTrigger>
        <PopoverContent container={container} side="top" align="end" sideOffset={8}>
          <div className="decision-review-stats-header">
            <PopoverTitle>
              <StatsIcon />
              {t('pill.title')}
            </PopoverTitle>
            <span className="decision-review-stats-total" aria-label={t('pill.total', { n: stats.reviewed })}>
              {stats.reviewed}
            </span>
          </div>
          {activeProfile && activeProfileLabel && activeProfileKindLabel && (
            <div className="decision-review-stats-active-profile">
              <div className="decision-review-stats-active-profile-top">
                <span className="decision-review-stats-active-profile-label">{t('pill.profile')}</span>
                <span className="decision-review-profile-kind-chip" data-kind={activeProfile.kind}>
                  {activeProfileKindLabel}
                </span>
              </div>
              <div className="decision-review-stats-active-profile-name" title={activeProfileLabel}>
                {activeProfileLabel}
              </div>
            </div>
          )}
          <dl className="decision-review-stats-list">
            {metrics.map(([metricLabel, value]) => (
              <div key={metricLabel}>
                <dt>{metricLabel}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
          {usageMetrics && (
            <div className="decision-review-stats-section">
              <div className="decision-review-stats-subheader">
                <span>{t('pill.usage.title')}</span>
                <span
                  className="decision-review-stats-usage-total"
                  aria-label={t('pill.usage.total', { count: totalTokensText })}
                  title={exactTokenTitle(totalTokens)}
                >
                  {totalTokensText}
                </span>
              </div>
              <dl className="decision-review-stats-list">
                {usageMetrics.map(([metricLabel, value, exact]) => (
                  <div key={metricLabel}>
                    <dt>{metricLabel}</dt>
                    <dd title={exact}>{value}</dd>
                  </div>
                ))}
              </dl>
            </div>
          )}
          {latency && latencyMetrics && (
            <div className="decision-review-stats-section">
              <div className="decision-review-stats-subheader">
                <span>{t('pill.latency.title')}</span>
                <span
                  className="decision-review-stats-latency-total"
                  aria-label={t('pill.latency.total', { time: totalLatencyText })}
                  title={exactDurationTitle(latency.totalMs)}
                >
                  {totalLatencyText}
                </span>
              </div>
              <dl className="decision-review-stats-list">
                {latencyMetrics.map(([metricLabel, value, exact]) => (
                  <div key={metricLabel}>
                    <dt>{metricLabel}</dt>
                    <dd title={exact}>{value}</dd>
                  </div>
                ))}
              </dl>
            </div>
          )}
        </PopoverContent>
      </Popover>
    </span>
  )
}

function StatsIcon() {
  return (
    <svg
      width={16}
      height={16}
      viewBox="0 0 16 16"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden
      strokeWidth={1}
      className="decision-review-stats-icon"
    >
      <path
        d="M6.59624 2.14853C7.50155 1.80917 8.49914 1.80919 9.40444 2.14859L13.9245 3.84317V7.11961C13.9245 11.6089 10.5565 13.5975 8.00035 14.5779C5.44423 13.5975 2.07544 11.6089 2.07544 7.11961V3.84317L6.59624 2.14853Z"
        stroke="currentColor"
        strokeLinejoin="round"
      />
      <path
        d="M5.75 10.15L8 4.95L10.25 10.15M6.43 8.59H9.57"
        stroke="currentColor"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

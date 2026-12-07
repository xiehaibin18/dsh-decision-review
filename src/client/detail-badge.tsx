/** @jsxRuntime classic */
import type { PluginsSubject } from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import * as React from 'react'
import type { ConfigResponse } from '../shared/contracts.js'
import type { ReviewApi } from './api.js'
import type { Translate } from './messages.js'
import { formatProfileLabel } from './profiles.js'

const PACKAGE_NAME = '@local/decision-review'
const ROW_ID = 'decision-review'

export function isDecisionReviewDetailSubject(subject: PluginsSubject): boolean {
  if (subject.kind === 'bundle') return subject.pkg.name === PACKAGE_NAME && subject.pkg.enabled
  if (subject.kind === 'row') {
    return subject.pkg.name === PACKAGE_NAME && subject.row.rowId === ROW_ID && subject.row.enabled
  }
  return false
}

export interface ReviewDetailBadgeProps {
  t: Translate
  api: ReviewApi
  subject: PluginsSubject
}

/** Compact live runtime status badge rendered beside Decision Review's plugin detail title. */
export function ReviewDetailBadge({ t, api, subject }: ReviewDetailBadgeProps) {
  const matched = isDecisionReviewDetailSubject(subject)
  const [config, setConfig] = React.useState<ConfigResponse | null>(null)

  React.useEffect(() => {
    if (!matched) {
      setConfig(null)
      return
    }
    const controller = new AbortController()
    api.loadConfig(controller.signal).then(
      (result) => {
        if (!controller.signal.aborted) setConfig(result)
      },
      () => {
        if (!controller.signal.aborted) setConfig(null)
      },
    )
    return () => controller.abort()
  }, [api, matched])

  if (!matched || config === null) return null

  const profileLabel = config.runtime.activeProfile ? formatProfileLabel(t, config.runtime.activeProfile) : null
  const state =
    config.problems.length > 0
      ? { tone: 'error' as const, label: t('badge.invalid') }
      : config.runtime.paused
        ? { tone: 'warn' as const, label: t('badge.paused') }
        : !config.runtime.accepting
          ? { tone: 'muted' as const, label: t('badge.closing') }
          : {
              tone: 'ok' as const,
              label: profileLabel ? t('badge.active.withProfile', { profile: profileLabel }) : t('badge.active'),
            }

  return (
    <span className="decision-review-detail-badge" data-tone={state.tone}>
      <span className="decision-review-detail-badge-dot" aria-hidden="true" />
      <span>{state.label}</span>
    </span>
  )
}

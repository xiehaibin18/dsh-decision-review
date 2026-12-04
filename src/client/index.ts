/**
 * Client half of the decision-review bundle. The row configuration page
 * uses the bundle's authenticated, same-origin routes. The stored API key
 * is write-only: the host never sends it back.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ComposerChainProps } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { PluginConfigViewProps, PluginDetailProps } from '@deepseek-ai/dsh-client-ui-plugin-manager/client'
import { languageForPath, useCodeHighlighter } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import type { PropsRenderFactories, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { createElement as h } from 'react'
import { createReviewApi } from './api.js'
import { ReviewDetailBadge } from './detail-badge.js'
import { CodeHighlightProvider, type CodeHighlightRuntime } from './highlighted-code.js'
import { MESSAGES, NS, type ResolveText, type Translate } from './messages.js'
import { ConfigPanel } from './panel.js'
import {
  selectDecisionReviewApproval,
  UnifiedApprovalComposer,
  type HostPendingApproval,
} from './pending-approval-card.js'
import { ApprovalStatsPill } from './stats-pill.js'
import css from './styles.css' with { type: 'text' }
import { NOTE } from './styles.js'
import controlCss from './ui/control-styles.generated.css' with { type: 'text' }

export const inject = ['slots', 'locale']

export function apply(ctx: Context): () => void {
  const disposeLocale = ctx.locale.register(NS, MESSAGES)
  const resolveText: ResolveText = (text) => ctx.locale.resolveText(text)
  const api = createReviewApi()
  const highlightRuntime: CodeHighlightRuntime | null =
    typeof languageForPath === 'function' && typeof useCodeHighlighter === 'function'
      ? { languageForPath, useCodeHighlighter }
      : null

  ctx.slots.inject('plugins.row.config', function () {
    return ctx.slots.register(
      { name: 'plugins.row.config', key: '@local/decision-review#decision-review', locale: NS },
      function RowConfig({ t, view }: PluginConfigViewProps & { t: Translate }) {
        if (view === 'summary') return h('span', { style: NOTE }, t('panel.desc'))
        return h(ConfigPanel, { t, resolveText, api })
      },
    )
  })

  ctx.slots.inject('plugins.detail.badge', function () {
    return ctx.slots.register(
      { name: 'plugins.detail.badge', id: 'decision-review-status', locale: NS },
      function DetailStatusBadge({ t, subject }: PluginDetailProps & { t: Translate }) {
        return h(ReviewDetailBadge, { t, api, subject })
      },
    )
  })

  ctx.slots.inject('conversation.composer.dock', function () {
    return ctx.slots.register(
      { name: 'conversation.composer.dock', id: 'decision-review-approvals', order: 2, locale: NS },
      function ComposerStats({ t, sessionId }: { t: Translate; sessionId?: string }) {
        return h(ApprovalStatsPill, { t, sessionId, api })
      },
    )
  })

  // Priority 0.5 sits after question prompts (0) and ahead of the host's default
  // ApprovalPanel (1), matching only approvals deferred by Decision Review.
  ctx.slots.inject('conversation.composer', function () {
    return ctx.slots.register(
      {
        name: 'conversation.composer',
        priority: 0.5,
        select: ({ pendingInteraction }: ComposerChainProps) => selectDecisionReviewApproval(pendingInteraction),
        locale: NS,
      },
      function DecisionReviewApprovalComposer({
        t,
        sessionId,
        matched,
        renderFactorySlot,
      }: PropsRuntime<'conversation.composer'> &
        PropsRenderFactories & {
          t: Translate
          matched: HostPendingApproval
        }) {
        return h(
          CodeHighlightProvider,
          { runtime: highlightRuntime },
          h(UnifiedApprovalComposer, {
            t,
            resolveText,
            sessionId,
            api,
            approval: matched,
            renderFactorySlot,
          }),
        )
      },
    )
  })

  const style = document.createElement('style')
  style.setAttribute('data-decision-review', '')
  style.textContent = css + '\n' + controlCss
  document.head.append(style)
  return () => {
    style.remove()
    disposeLocale()
  }
}

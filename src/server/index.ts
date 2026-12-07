/**
 * Host entry point for profile-installed decision review.
 * The host injects its services; the built plugin has no host runtime imports.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { SessionStartSource } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-app-boot'
import type {} from '@deepseek-ai/dsh-permission-presets'
import type { Session } from '@deepseek-ai/dsh-session'
import type { PreToolDecision, ToolExecution } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-user-approval'
import { Cause, Effect, Exit, ManagedRuntime, Result } from 'effect'
import type { ReviewDecision } from '../shared/contracts.js'
import { decisionsClassifyRiskEffect, decisionsMessages, toComposeInput, validateAnswers } from './decisions-engine.js'
import { fromAbortablePromise, runTracked } from './effect-util.js'
import { WorkingDirectoryError, type ReviewFailure } from './errors.js'
import { findAssistantMessageForCall } from './explain-engine.js'
import {
  googleDecisionsBody,
  googleDecisionsClassifyRiskEffect,
  googleDecisionsInput,
  validateGoogleAnswers,
} from './google-decisions-engine.js'
import { isRecord } from './json.js'
import { buildPendingReview } from './pending-store.js'
import {
  parseResponsesPayload,
  responsesBody,
  responsesClassifyRiskEffect,
  responsesInputMessages,
} from './responses-engine.js'
import {
  createRateLimitGate,
  fetchWithRateLimitRetryEffect,
  parseDurationHeaderMs,
  parseRetryAfterMs,
} from './rate-limit.js'
import { AUTO_PRESENTATION, askUser, denied, failed, humanWhy, settingsInvalidDecision } from './review-outcome.js'
import { guarded, reviewRoutes } from './routes.js'
import {
  DecisionDiagnosticsService,
  ExplainContextService,
  makePluginServicesLayer,
  PendingReviewService,
  ReviewRuntimeState,
  ReviewTrailService,
  SettingsStore,
  type PluginServices,
} from './services.js'
import { readDecision, sessionClassifyRiskEffect } from './session-engine.js'
import { normalizeSettings, resolveActiveProfile, SETTINGS_FILE, summarizeProfile } from './settings.js'
import { snapshotAutoReview } from './snapshot.js'
import { createReviewTrail, type ReviewRoute } from './trail.js'
import { composeDecision } from './verdict.js'

export { decisionsMessages, toComposeInput, validateAnswers }
export { googleDecisionsBody, googleDecisionsInput, validateGoogleAnswers }
export { parseResponsesPayload, responsesBody, responsesInputMessages }
export { createRateLimitGate, fetchWithRateLimitRetryEffect, parseDurationHeaderMs, parseRetryAfterMs }
export { humanWhy }
export { readDecision }
export { normalizeSettings, resolveActiveProfile }
export { createReviewTrail }
export { composeDecision }

export const name = 'decision-review'
export const inject = ['approval', 'llm', 'permissionPresets', 'sessions', 'tools', 'workingDirectory']

const AUTO_PRESET = 'auto'
// FiberState.ACTIVE and Context.root in the host's Cordis runtime. Profile bundles cannot import @deepseek-ai/cordis.
const CORDIS_FIBER_ACTIVE = 2
const CORDIS_ROOT = Symbol.for('cordis.root')
const RUN_CODE_NAME = 'run_code'
const DEFAULT_PTC_TIMEOUT_MS = 120_000
const DEFAULT_PTC_MAX_TIMEOUT_MS = 600_000
/** Structurally side-effect-free read-only, UI, and session-local tools: never reviewed, always delegated. */
export const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  // Filesystem read-only discovery & skills
  'read',
  'read_image',
  'grep',
  'glob',
  'skill',
  // User interaction & session-local UI / planning state
  'ask_user_question',
  'exit_plan_mode',
  'todo_write',
  'present',
  'timeline_tasks',
  'timeline_pull',
  'timeline_tree',
  'timeline_read',
  'timeline_reply',
  // Read-only runtime, workspace, job, terminal, session, agent, goal, schedule, team & MCP resource inspection
  'lsp',
  'load_workspace_dependencies',
  'cordis_inspect',
  'job_list',
  'job_output',
  'terminal_list',
  'terminal_read',
  'user_terminal_list',
  'user_terminal_read',
  'list_agents',
  'list_subagent_models',
  'wait_agent',
  'list_session',
  'list_workspace',
  'session_search',
  'session_trace',
  'session_event_search',
  'session_event_read',
  'session_event_trace',
  'get_goal',
  'schedule_list',
  'schedule_view',
  'list_mcp_resources',
  'list_mcp_resource_templates',
  'read_mcp_resource',
  'team_task_get',
  'team_task_list',
])

/** Resolve the active profile directory: the host's profile context first
 * (it names the profile this host actually runs), then an explicit
 * DSH_PROFILE_DIR override, then the legacy desktop default. */
function resolveProfileDir(ctx: Context): string {
  const profile = typeof ctx.get === 'function' ? ctx.get('profileContext') : undefined
  const dir =
    (typeof profile?.dir === 'string' && profile.dir !== '' ? profile.dir : undefined) ||
    process.env.DSH_PROFILE_DIR ||
    (process.env.HOME ? `${process.env.HOME}/.dsh/profiles/desktop` : undefined)
  if (!dir) throw new Error('decision-review: no profile directory (no host profile context, DSH_PROFILE_DIR, or HOME)')
  return dir
}

function isUnchosenMainSession(session: Session, source: SessionStartSource): boolean {
  const { origin, parentSession, isSeeded } = session.header
  return source === 'startup' && origin !== 'subagent' && parentSession === undefined && !isSeeded && session.seq === 0
}

/** Read the Cordis 4.2+ root fiber state via `Symbol.for('cordis.root')` (`Context.root`). */
function cordisRootFiberState(ctx: Context): number | undefined {
  const root: unknown = Reflect.get(ctx, CORDIS_ROOT)
  return isRecord(root) && isRecord(root.fiber) && typeof root.fiber.state === 'number' ? root.fiber.state : undefined
}

function readPtcTimeoutBounds(ctx: Context): { defaultMs: number; maxMs: number } {
  const getter: unknown = Reflect.get(ctx, 'get')
  const runtime: unknown = typeof getter === 'function' ? Reflect.apply(getter, ctx, ['ptcRuntime']) : undefined
  const timeout = isRecord(runtime) && isRecord(runtime.timeout) ? runtime.timeout : null
  const defaultMs =
    timeout && typeof timeout.defaultMs === 'number' && Number.isFinite(timeout.defaultMs) && timeout.defaultMs > 0
      ? timeout.defaultMs
      : DEFAULT_PTC_TIMEOUT_MS
  const maxMs =
    timeout && typeof timeout.maxMs === 'number' && Number.isFinite(timeout.maxMs) && timeout.maxMs > 0
      ? timeout.maxMs
      : DEFAULT_PTC_MAX_TIMEOUT_MS
  return { defaultMs: Math.min(defaultMs, maxMs), maxMs }
}

function resolvePtcBudgetMs(ctx: Context, args: unknown): number {
  const { defaultMs, maxMs } = readPtcTimeoutBounds(ctx)
  const requested = isRecord(args) ? args.timeoutMs : undefined
  if (typeof requested === 'number' && Number.isFinite(requested) && requested > 0) {
    return Math.min(requested, maxMs)
  }
  return defaultMs
}

interface PtcDeadlinePauseLease {
  resume(): void
}

function pausePtcDeadline(
  ctx: Context,
  callId: unknown,
  reason: string,
  signal?: AbortSignal,
): PtcDeadlinePauseLease | null {
  const bail: unknown = Reflect.get(ctx, 'bail')
  if (typeof bail !== 'function' || callId === undefined) return null
  const result: unknown = Reflect.apply(bail, ctx, [
    'ptc/pause-deadline',
    { callId, reason, ...(signal === undefined ? {} : { signal }) },
  ])
  if (!isRecord(result) || typeof result.resume !== 'function') return null
  const resume = result.resume
  return {
    resume() {
      Reflect.apply(resume, result, [])
    },
  }
}

function supportsPtcDeadlinePause(ctx: Context, callId: unknown): boolean {
  const bail: unknown = Reflect.get(ctx, 'bail')
  if (typeof bail !== 'function' || callId === undefined) return false
  const status: unknown = Reflect.apply(bail, ctx, ['ptc/deadline-status', callId])
  return isRecord(status) && typeof status.paused === 'boolean'
}

interface EngineReviewOutput {
  readonly decision: ReviewDecision
  readonly telemetry: {
    readonly ms: number
    readonly answers: unknown
    readonly usage: unknown
  }
}

const evaluatePreExecute = Effect.fnUntraced(function* (
  ctx: Context,
  exec: ToolExecution,
  next: () => Promise<PreToolDecision>,
): Effect.fn.Return<PreToolDecision, never, PluginServices> {
  const agent = exec.agent
  if (agent === undefined) {
    return yield* Effect.promise(next)
  }
  const store = yield* SettingsStore
  const trail = yield* ReviewTrailService
  const pending = yield* PendingReviewService
  const explain = yield* ExplainContextService
  const diagnostics = yield* DecisionDiagnosticsService
  const state = yield* ReviewRuntimeState

  const { settings, problems } = yield* store.snapshot
  const activeProfile = resolveActiveProfile(settings)
  const profileSummary = summarizeProfile(activeProfile)
  const shown = state.shownSchemasFor(agent.session)

  // Structurally read-only calls have no side effects to judge; keep the
  // shown-schema memory consistent for later history prefixes, then skip
  // the reviewer entirely (latency, tokens, and refusal ask-spam).
  // User-configured `exemptTools` only apply while stored settings are healthy.
  const isExemptTool =
    READ_ONLY_TOOLS.has(exec.name) || (problems.length === 0 && settings.exemptTools.includes(exec.name))
  if (isExemptTool) {
    const cwd = yield* fromAbortablePromise(
      (signal) => ctx.workingDirectory.ensure(agent, signal),
      (cause) => new WorkingDirectoryError({ cause }),
      { signal: exec.signal },
    ).pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          yield* trail.record({
            event: 'review',
            session: agent.session.id,
            engine: activeProfile.kind,
            profileId: profileSummary.id,
            profileName: profileSummary.name,
            protocol: profileSummary.protocol,
            tool: exec.name,
            callId: exec.callId,
            route: 'fail',
            error: error.message,
          })
          return null
        }),
      ),
    )
    if (cwd === null) return failed(exec, new Error('decision-review: working directory lookup failed'))
    const snapshot = snapshotAutoReview(agent, exec, cwd, shown)
    shown.set(snapshot.pending.key, snapshot.pending.schema)
    return yield* Effect.promise(next)
  }

  // Invalid stored settings stop review: nothing is allowed on the
  // strength of values that were replaced by defaults, and nothing can be
  // sent to the user either (see settingsInvalidDecision).
  const classify: Effect.Effect<EngineReviewOutput, ReviewFailure> =
    problems.length > 0
      ? Effect.succeed({
          decision: settingsInvalidDecision(problems.map(({ detail }) => detail)),
          telemetry: { ms: 0, answers: null, usage: null },
        })
      : activeProfile.kind === 'session'
        ? sessionClassifyRiskEffect(ctx, agent, exec, exec.signal, shown, settings)
        : activeProfile.kind === 'llm'
          ? responsesClassifyRiskEffect(ctx, agent, exec, exec.signal, shown, activeProfile, settings, state.rateLimit)
          : activeProfile.protocol === 'google-decisions'
            ? googleDecisionsClassifyRiskEffect(
                ctx,
                agent,
                exec,
                exec.signal,
                shown,
                activeProfile,
                settings,
                state.rateLimit,
              )
            : decisionsClassifyRiskEffect(
                ctx,
                agent,
                exec,
                exec.signal,
                shown,
                activeProfile,
                settings,
                diagnostics,
                state.rateLimit,
              )

  const reviewPauseLease =
    exec.parent !== undefined ? pausePtcDeadline(ctx, exec.callId, 'decision-review', exec.signal) : null
  const reviewResult = yield* Effect.result(classify).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        reviewPauseLease?.resume()
      }),
    ),
  )

  if (!state.isAccepting()) return { kind: 'cancel' }
  if (Result.isFailure(reviewResult)) {
    const error = reviewResult.failure
    yield* trail.record({
      event: 'review',
      session: agent.session.id,
      engine: activeProfile.kind,
      profileId: profileSummary.id,
      profileName: profileSummary.name,
      protocol: profileSummary.protocol,
      tool: exec.name,
      callId: exec.callId,
      route: 'fail',
      error: error.message,
    })
    return failed(exec, error)
  }

  const { decision, telemetry } = reviewResult.success
  const record = (route: ReviewRoute, downstreamKind?: PreToolDecision['kind']) =>
    trail.record({
      event: 'review',
      session: agent.session.id,
      engine: activeProfile.kind,
      profileId: profileSummary.id,
      profileName: profileSummary.name,
      protocol: profileSummary.protocol,
      tool: exec.name,
      callId: exec.callId,
      route,
      ms: telemetry.ms,
      decision,
      answers: telemetry.answers,
      usage: telemetry.usage,
      ...(downstreamKind === undefined ? {} : { downstream: downstreamKind }),
    })

  if (decision.decision === 'deny') {
    // Denial routing: 'final' always closes here (reason feeds back to the
    // model, which may adapt); 'ask' defers to the session approval policy
    // — ask sessions prompt the user, never sessions final-deny. A matched
    // operator deny rule (`hardDeny`) and a decision made without trusted
    // settings (`final`) always close here, whatever else was found.
    const routeFinal =
      settings.denialRoute === 'final' ||
      ctx.approval.overrideOf(agent.session) === 'never' ||
      decision.hardDeny !== undefined ||
      decision.final === true
    if (routeFinal) {
      yield* record('final')
      return denied(exec, decision.reason)
    }
  }

  const downstream = yield* Effect.promise(next)
  if (!state.isAccepting()) return { kind: 'cancel' }
  // The trail records outcomes: a call another layer denied or deferred
  // is not an auto-pass, whatever the reviewer's own verdict was.
  if (downstream.kind !== 'allow') {
    yield* record(downstream.kind === 'ask' ? 'ask' : 'final', downstream.kind)
    return downstream
  }
  if (decision.decision === 'allow') {
    yield* record('allow')
    return downstream
  }
  yield* record('ask')
  if (!exec.signal.aborted) {
    const rootCallId = String(exec.rootCallId ?? exec.callId)
    const ptcDeadlineAt =
      exec.parent !== undefined && !supportsPtcDeadlinePause(ctx, exec.callId)
        ? state.ptcDeadlines.get(agent.session.id, rootCallId)
        : null
    yield* pending.stage(
      agent.session.id,
      buildPendingReview(exec, decision, telemetry.answers, settings, ptcDeadlineAt),
    )
    explain.stageCall(agent.session.id, String(exec.callId), {
      rootCallId,
      assistantMessage: findAssistantMessageForCall(agent.session, rootCallId),
    })
    exec.signal.addEventListener(
      'abort',
      () => {
        Effect.runSync(pending.clear(agent.session.id, exec.callId))
        explain.clearCall(agent.session.id, String(exec.callId))
      },
      { once: true },
    )
  }
  return askUser(exec, decision)
})

export function apply(ctx: Context): void {
  const permissionPresets = ctx.permissionPresets
  const profileDirectory = resolveProfileDir(ctx)
  const settingsPath = `${profileDirectory}/${SETTINGS_FILE}`
  const runtime = ManagedRuntime.make(makePluginServicesLayer(profileDirectory, settingsPath))
  const { holder, state, pending, explain, trail } = runtime.runSync(
    Effect.gen(function* () {
      const store = yield* SettingsStore
      return {
        holder: yield* store.snapshot,
        state: yield* ReviewRuntimeState,
        pending: yield* PendingReviewService,
        explain: yield* ExplainContextService,
        trail: yield* ReviewTrailService,
      }
    }),
  )
  const routes = reviewRoutes(ctx)

  ctx.effect(function* () {
    const stopListener = ctx.on(
      'tools/pre-execute',
      async (exec, next): Promise<PreToolDecision> => {
        const agent = exec.agent
        if (agent === undefined || (exec.parent === undefined && exec.name === RUN_CODE_NAME)) return next()
        if (permissionPresets.current(agent.session) !== AUTO_PRESET) return next()
        if (!state.isAccepting()) return { kind: 'cancel' }

        const exit = await runtime.runPromiseExit(runTracked(state.reviewFibers, evaluatePreExecute(ctx, exec, next)))
        if (Exit.isSuccess(exit)) return exit.value
        if (Cause.hasInterruptsOnly(exit.cause) || !state.isAccepting()) return { kind: 'cancel' }
        return failed(exec, Cause.squash(exit.cause))
      },
      { prepend: true },
    )
    yield stopListener

    // The pinned host reads only the first argument; retain presentation for hosts that accept it.
    const registerAuto: (
      admit: () => void,
      presentation: typeof AUTO_PRESENTATION,
    ) => ReturnType<typeof permissionPresets.registerAuto> = permissionPresets.registerAuto.bind(permissionPresets)
    const stopContribution = registerAuto(() => {
      if (!state.isAccepting()) throw new Error('decision-review: integration is closing')
    }, AUTO_PRESENTATION)
    yield stopContribution

    // Agent creation runs after the Session is writable and setup has settled.
    // Prepend puts this dependent listener ahead of the provider's initial
    // permission pin. Any prior record, including an empty restore's end-seed
    // marker or a choice recorded by setup, rules out the new-session default.
    yield ctx.on(
      'agent/created',
      ({ agent, source, signal }) => {
        if (!state.isAccepting() || signal?.aborted || !isUnchosenMainSession(agent.session, source)) return
        permissionPresets.set(agent.session, AUTO_PRESET)
      },
      { prepend: true },
    )

    // Passive capture of outer PTC `run_code` elapsed deadlines so inner approval cards can display a live countdown.
    yield ctx.on('tools/execute', async (exec, next) => {
      if (
        !state.isAccepting() ||
        exec.agent === undefined ||
        exec.parent !== undefined ||
        exec.name !== RUN_CODE_NAME
      ) {
        return next()
      }
      const sessionId = exec.agent.session.id
      const rootCallId = String(exec.callId)
      state.ptcDeadlines.start(sessionId, rootCallId, resolvePtcBudgetMs(ctx, exec.arguments))
      try {
        return await next()
      } finally {
        state.ptcDeadlines.clear(sessionId, rootCallId)
      }
    })

    // Passive capture of main-session LLM requests so the approval card's
    // "Explain" action can replay the warm prompt-cache prefix without touching session history.
    yield ctx.on('llm/stream', (options, next) => {
      if (state.isAccepting()) explain.captureRequest(options)
      return next()
    })

    // Drop any staged review if the call finishes without entering `approval/request`
    // (for example, when the host's effective approval policy is `never`).
    yield ctx.on('tools/result', (exec) => {
      if (exec.agent) {
        Effect.runSync(pending.clear(exec.agent.session.id, exec.callId))
        explain.clearCall(exec.agent.session.id, String(exec.callId))
      }
    })

    // Prepend ahead of host/remote approval answerers so a staged review is
    // published only while the host is actually awaiting approval, withdrawn
    // immediately when approval settles or aborts, and every settled ask feeds stats.
    yield ctx.on(
      'approval/request',
      async (req, next) => {
        const callId = req.callId
        const approvalPauseLease =
          callId !== undefined ? pausePtcDeadline(ctx, callId, 'decision-review:approval', req.signal) : null
        let clearPending: (() => void) | undefined
        if (callId !== undefined) {
          clearPending = () => {
            Effect.runSync(pending.clear(req.agent.session.id, callId))
            explain.clearCall(req.agent.session.id, String(callId))
          }
          Effect.runSync(pending.activate(req.agent.session.id, callId))
          req.signal?.addEventListener('abort', clearPending, { once: true })
        }
        try {
          const outcome = await next()
          if (req.toolName === RUN_CODE_NAME && callId !== undefined) {
            state.ptcDeadlines.refresh(req.agent.session.id, String(callId))
          }
          Effect.runSync(
            trail.record({
              event: 'approval',
              session: String(req.agent.session.id).replace(/^session-/, ''),
              tool: req.toolName,
              callId: req.callId,
              outcome,
            }),
          )
          return outcome
        } finally {
          approvalPauseLease?.resume()
          if (clearPending !== undefined) {
            req.signal?.removeEventListener('abort', clearPending)
            clearPending()
          }
        }
      },
      { prepend: true },
    )

    yield async () => {
      state.stopAccepting()
      try {
        // Root unload begins before child cleanup; only live plugin removal changes Session policy.
        if (cordisRootFiberState(ctx) === CORDIS_FIBER_ACTIVE) {
          for (const session of ctx.sessions.list()) {
            if (permissionPresets.current(session) !== AUTO_PRESET) continue
            permissionPresets.set(session, 'danger-full-access')
          }
        }
      } finally {
        Effect.runSync(pending.clearAll)
        explain.clearAll()
        state.ptcDeadlines.clearAll()
        await runtime.dispose()
      }
    }
  }, 'decision-review lifecycle')

  // Mount the routes inside the host Connection's authentication fence; they
  // exist only while that service does.
  ctx.inject(['connection'], (scope) => {
    for (const route of routes) {
      scope.effect(
        () =>
          scope.connection.fetch.register({
            path: route.path,
            methods: route.methods,
            requestBody: 'buffered',
            fetch: guarded(runtime, route.handle),
          }),
        `decision-review: ${route.path}`,
      )
    }
  })

  if (holder.problems.length > 0) {
    console.warn(
      `[decision-review] review is STOPPED and calls that need it are denied until valid settings are saved from the plugin page: ${holder.problems.map(({ detail }) => detail).join('; ')}`,
    )
  }
  const active = resolveActiveProfile(holder.settings)
  console.info(
    `[decision-review] ready: profile=${active.id} kind=${active.kind}${active.kind === 'session' ? '' : ` protocol=${active.protocol} endpoint=${active.endpoint}`}`,
  )
}

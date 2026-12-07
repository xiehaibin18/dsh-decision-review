import fs from 'node:fs'
import type { Session } from '@deepseek-ai/dsh-session'
import { Context, Effect, FiberSet, Layer } from 'effect'
import type { PendingReview, ReviewStats } from '../shared/contracts.js'
import { createDecisionDiagnostics } from './decisions-engine.js'
import { RouteRequestError, SettingsValidationError } from './errors.js'
import { createExplainContextStore, type ExplainContextStore } from './explain-engine.js'
import { errorCode } from './json.js'
import {
  createPendingReviewStore,
  createPtcDeadlineTracker,
  type PendingReviewStore,
  type PtcDeadlineTracker,
} from './pending-store.js'
import { createRateLimitGate, type RateLimitGate } from './rate-limit.js'
import {
  loadSettings,
  mergeSettingsUpdate,
  normalizeSettings,
  saveSettings,
  type Settings,
  type StoredSettings,
} from './settings.js'
import type { ShownSchemas } from './snapshot.js'
import { createReviewTrail, type TrailEntry } from './trail.js'

/** Keep a copy of a settings file that could not be read before the next save
 * replaces it, so a repair never destroys the only copy of a stored key. */
function backUpDamagedSettings(settingsPath: string): Effect.Effect<void, RouteRequestError> {
  return Effect.try({
    try: () => {
      fs.copyFileSync(settingsPath, `${settingsPath}.invalid-${Date.now()}`)
    },
    catch: (error) => {
      if (errorCode(error) === 'ENOENT') return null
      return new RouteRequestError({
        status: 500,
        detail: `could not back up the unreadable settings file first: ${error instanceof Error ? error.message : String(error)}`,
      })
    },
  }).pipe(Effect.catch((error) => (error === null ? Effect.void : Effect.fail(error))))
}

export class SettingsStore extends Context.Service<
  SettingsStore,
  {
    readonly snapshot: Effect.Effect<StoredSettings>
    readonly save: (
      update: Record<string, unknown>,
    ) => Effect.Effect<Settings, SettingsValidationError | RouteRequestError>
  }
>()('@local/decision-review/SettingsStore') {
  static layer(settingsPath: string, initial?: StoredSettings) {
    return Layer.sync(SettingsStore, () => {
      const holder = initial ?? loadSettings(settingsPath)
      return SettingsStore.of({
        snapshot: Effect.sync(() => holder),
        save: Effect.fnUntraced(function* (update: Record<string, unknown>) {
          const next = yield* Effect.try({
            try: () => normalizeSettings(mergeSettingsUpdate(holder.settings, update), { strict: true }),
            catch: (error) => {
              if (error instanceof SettingsValidationError) return error
              return new RouteRequestError({
                status: 500,
                detail: error instanceof Error ? error.message : String(error),
              })
            },
          })
          if (holder.damaged) yield* backUpDamagedSettings(settingsPath)
          yield* Effect.try({
            try: () => saveSettings(settingsPath, next),
            catch: (error) =>
              new RouteRequestError({
                status: 500,
                detail: error instanceof Error ? error.message : String(error),
              }),
          })
          holder.settings = next
          holder.problems = []
          holder.damaged = false
          return next
        }),
      })
    })
  }
}

export class ReviewTrailService extends Context.Service<
  ReviewTrailService,
  {
    readonly record: (entry: TrailEntry) => Effect.Effect<void>
    readonly stats: (sessionId: string) => Effect.Effect<ReviewStats>
  }
>()('@local/decision-review/ReviewTrailService') {
  static layer(profileDirectory: string) {
    return Layer.sync(ReviewTrailService, () => {
      const trail = createReviewTrail(profileDirectory)
      return ReviewTrailService.of({
        record: (entry) => Effect.sync(() => trail.record(entry)),
        stats: (sessionId) => Effect.sync(() => trail.stats(sessionId)),
      })
    })
  }
}

export class PendingReviewService extends Context.Service<
  PendingReviewService,
  {
    readonly stage: (sessionId: string, review: PendingReview) => Effect.Effect<void>
    readonly activate: (sessionId: string, callId: string) => Effect.Effect<void>
    readonly get: (sessionId: string, callId: string) => Effect.Effect<PendingReview | null>
    readonly clear: (sessionId: string, callId: string) => Effect.Effect<void>
    readonly clearAll: Effect.Effect<void>
  }
>()('@local/decision-review/PendingReviewService') {
  static layer(store?: PendingReviewStore) {
    return Layer.sync(PendingReviewService, () => {
      const pending = store ?? createPendingReviewStore()
      return PendingReviewService.of({
        stage: (sessionId, review) => Effect.sync(() => pending.stage(sessionId, review)),
        activate: (sessionId, callId) => Effect.sync(() => pending.activate(sessionId, callId)),
        get: (sessionId, callId) => Effect.sync(() => pending.get(sessionId, callId)),
        clear: (sessionId, callId) => Effect.sync(() => pending.clear(sessionId, callId)),
        clearAll: Effect.sync(() => pending.clearAll()),
      })
    })
  }
}

export type DecisionDiagnostics = ReturnType<typeof createDecisionDiagnostics>

export class DecisionDiagnosticsService extends Context.Service<DecisionDiagnosticsService, DecisionDiagnostics>()(
  '@local/decision-review/DecisionDiagnosticsService',
) {
  static readonly layer = Layer.effect(
    DecisionDiagnosticsService,
    Effect.gen(function* () {
      const trail = yield* ReviewTrailService
      const record =
        process.env.DSH_DECISIONS_CACHE_DIAGNOSTICS === '1'
          ? (session: string, callId: string, diagnostic: unknown) => {
              Effect.runSync(trail.record({ event: 'decisions-cache-diagnostic', session, callId, diagnostic }))
            }
          : undefined
      return DecisionDiagnosticsService.of(createDecisionDiagnostics(record))
    }),
  )
}

export class ReviewRuntimeState extends Context.Service<
  ReviewRuntimeState,
  {
    readonly reviewFibers: FiberSet.FiberSet<unknown, unknown>
    readonly routeFibers: FiberSet.FiberSet<unknown, unknown>
    readonly isAccepting: () => boolean
    readonly stopAccepting: () => void
    readonly activeCount: () => number
    readonly shownSchemasFor: (session: Session) => ShownSchemas
    readonly ptcDeadlines: PtcDeadlineTracker
    readonly rateLimit: RateLimitGate
  }
>()('@local/decision-review/ReviewRuntimeState') {
  static readonly layer = Layer.effect(
    ReviewRuntimeState,
    Effect.gen(function* () {
      const reviewFibers = yield* FiberSet.make()
      const routeFibers = yield* FiberSet.make()
      const shownBySession = new WeakMap<Session, ShownSchemas>()
      const ptcDeadlines = createPtcDeadlineTracker()
      const rateLimit = createRateLimitGate()
      let accepting = true
      return ReviewRuntimeState.of({
        reviewFibers,
        routeFibers,
        isAccepting: () => accepting && reviewFibers.state._tag === 'Open',
        stopAccepting: () => {
          accepting = false
        },
        activeCount: () => (reviewFibers.state._tag === 'Open' ? reviewFibers.state.backing.size : 0),
        shownSchemasFor: (session) => {
          let shown = shownBySession.get(session)
          if (shown === undefined) {
            shown = new Map()
            shownBySession.set(session, shown)
          }
          return shown
        },
        ptcDeadlines,
        rateLimit,
      })
    }),
  )
}

export class ExplainContextService extends Context.Service<ExplainContextService, ExplainContextStore>()(
  '@local/decision-review/ExplainContextService',
) {
  static layer(store?: ExplainContextStore) {
    return Layer.sync(ExplainContextService, () => ExplainContextService.of(store ?? createExplainContextStore()))
  }
}

export type PluginServices =
  | SettingsStore
  | ReviewTrailService
  | PendingReviewService
  | ExplainContextService
  | DecisionDiagnosticsService
  | ReviewRuntimeState

export function makePluginServicesLayer(
  profileDirectory: string,
  settingsPath: string,
  initialSettings?: StoredSettings,
): Layer.Layer<PluginServices> {
  const trailLayer = ReviewTrailService.layer(profileDirectory)
  const diagnosticsLayer = DecisionDiagnosticsService.layer.pipe(Layer.provide(trailLayer))
  return Layer.mergeAll(
    SettingsStore.layer(settingsPath, initialSettings),
    trailLayer,
    PendingReviewService.layer(),
    ExplainContextService.layer(),
    diagnosticsLayer,
    ReviewRuntimeState.layer,
  )
}

import { Effect, Fiber, FiberSet } from 'effect'

export interface AbortablePromiseOptions {
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
}

/**
 * Bridge an AbortSignal-driven Promise into an interruptible Effect that aborts
 * the underlying operation AND drains the Promise before interruption completes.
 *
 * When `timeoutMs` is set, composes `AbortSignal.timeout(timeoutMs)` so upstream
 * callers observe a standard `TimeoutError` abort reason.
 */
export function fromAbortablePromise<A, E>(
  run: (signal: AbortSignal) => Promise<A>,
  onError: (error: unknown, signal: AbortSignal) => E,
  options?: AbortablePromiseOptions,
): Effect.Effect<A, E> {
  return Effect.callback<A, E>((resume) => {
    const controller = new AbortController()
    const signals: AbortSignal[] = [controller.signal]
    if (options?.signal !== undefined) signals.push(options.signal)
    if (options?.timeoutMs !== undefined) signals.push(AbortSignal.timeout(options.timeoutMs))
    const signal = signals.length === 1 ? controller.signal : AbortSignal.any(signals)
    const promise = run(signal)
    promise.then(
      (value) => resume(Effect.succeed(value)),
      (error) => resume(Effect.fail(onError(error, signal))),
    )
    return Effect.promise(async () => {
      controller.abort()
      await promise.then(
        () => undefined,
        () => undefined,
      )
    })
  })
}

/** Whether an error or signal reason represents an `AbortSignal.timeout` expiry. */
export function isTimeoutReason(error: unknown, signal?: AbortSignal): boolean {
  return (
    (error instanceof Error && error.name === 'TimeoutError') ||
    (signal?.reason instanceof Error && signal.reason.name === 'TimeoutError')
  )
}

/**
 * Run an Effect inside a scoped `FiberSet` and await its completion, interrupting
 * the tracked fiber if the awaiting fiber itself is interrupted.
 */
export function runTracked<A, E, R>(
  fibers: FiberSet.FiberSet<unknown, unknown>,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> {
  return Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const fiber = yield* FiberSet.run(fibers, effect)
      return yield* restore(Fiber.join(fiber)).pipe(Effect.onInterrupt(() => Fiber.interrupt(fiber)))
    }),
  )
}

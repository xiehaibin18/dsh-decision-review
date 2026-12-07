import { Data } from 'effect'
import type { SettingsIssue } from '../shared/contracts.js'

/** Raised when a review request or stream exceeds the configured timeout. */
export class ReviewTimeoutError extends Data.TaggedError('ReviewTimeoutError')<{
  readonly timeoutMs: number
  readonly cause?: unknown
}> {
  override get message(): string {
    if (this.cause instanceof Error && this.cause.message) return this.cause.message
    return `decision-review: review timed out after ${this.timeoutMs}ms`
  }
}

/** Raised when an external reviewer API returns a non-2xx HTTP status. */
export class DecisionsHttpError extends Data.TaggedError('DecisionsHttpError')<{
  readonly status: number
  readonly body: string
  readonly provider?: string
}> {
  override get message(): string {
    return `${this.provider ?? 'decisions'} HTTP ${this.status}: ${this.body}`
  }
}

/** Raised when the Decisions HTTP call fails before receiving a response or aborts. */
export class DecisionsTransportError extends Data.TaggedError('DecisionsTransportError')<{
  readonly cause: unknown
  readonly aborted: boolean
}> {
  override get message(): string {
    return this.cause instanceof Error ? this.cause.message : String(this.cause)
  }
}

/** Raised when a Decisions API 2xx payload violates the required answer contract. */
export class DecisionsProtocolError extends Data.TaggedError('DecisionsProtocolError')<{
  readonly detail: string
  readonly httpStatus?: number
}> {
  override get message(): string {
    return this.detail
  }
}

/** Raised when the host session LLM review stream breaks protocol, aborts, or fails. */
export class SessionStreamError extends Data.TaggedError('SessionStreamError')<{
  readonly detail: string
}> {
  override get message(): string {
    return this.detail
  }
}

/** Raised when resolving the agent's working directory fails before review. */
export class WorkingDirectoryError extends Data.TaggedError('WorkingDirectoryError')<{
  readonly cause: unknown
}> {
  override get message(): string {
    return this.cause instanceof Error ? this.cause.message : String(this.cause)
  }
}

/** Raised when strict settings validation rejects a save payload. */
export class SettingsValidationError extends Data.TaggedError('SettingsValidationError')<{
  readonly issue: SettingsIssue
  readonly detail: string
}> {
  override get message(): string {
    return this.detail
  }
}

/** Raised when a Connection route turns a validation or I/O failure into an HTTP status. */
export class RouteRequestError extends Data.TaggedError('RouteRequestError')<{
  readonly status: number
  readonly detail: string
  readonly issue?: SettingsIssue
}> {
  override get message(): string {
    return this.detail
  }
}

export type ReviewFailure =
  | ReviewTimeoutError
  | DecisionsHttpError
  | DecisionsTransportError
  | DecisionsProtocolError
  | SessionStreamError
  | WorkingDirectoryError

/**
 * The one place that reads an API error body.
 *
 * Errors are RFC 9457 problem documents: `detail` is what went wrong with
 * this request, `title` the kind of failure, `status` the HTTP status (a
 * number), `code` the word to branch on, `errors` the fields that failed
 * validation. Before that the API answered in Nest's shape, `{ statusCode,
 * message, error }`, and for a while sends both; the old members are read
 * only where the new ones are missing, so a page works against either.
 */
export interface ApiProblem {
  /** The HTTP status the body names: `status`, or `statusCode` before it. */
  status?: number
  /** The machine word for the failure (`not_found`, `INSUFFICIENT_CREDITS`...). */
  code?: string
  /** The sentence to show: `detail`, else the old `message`, else `title`. */
  message?: string
  title?: string
  /** With `validation_failed`: the names of the fields that failed. */
  fields: string[]
  /** An assistant action's state on a 409 (`executed`, `expired`...). */
  actionStatus?: string
}

/** The shape an axios error carries. */
interface ApiErrorLike {
  response?: { status?: number; data?: unknown }
}

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value ? value : undefined

/** `message` as Nest sent it: a sentence, or one sentence per failed field. */
function legacyMessage(value: unknown): string | undefined {
  if (Array.isArray(value)) {
    return text(value.filter((part) => typeof part === 'string' && part).join('; '))
  }
  return text(value)
}

/** An error body, already parsed, as the members a page may use. */
export function readProblem(body: unknown): ApiProblem {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { fields: [] }
  const b = body as Record<string, unknown>
  const title = text(b.title)
  const fields = Array.isArray(b.errors)
    ? b.errors
        .map((entry) => (entry && typeof entry === 'object' ? (entry as { field?: unknown }).field : undefined))
        .filter((field): field is string => typeof field === 'string' && field.length > 0)
    : []
  return {
    status: typeof b.status === 'number' ? b.status : typeof b.statusCode === 'number' ? b.statusCode : undefined,
    code: text(b.code),
    message: text(b.detail) ?? legacyMessage(b.message) ?? title,
    title,
    fields,
    // A string `status` is where the action's state was before `status`
    // became the HTTP status.
    actionStatus: text(b.actionStatus) ?? text(b.status),
  }
}

/** The problem an axios error carries; empty when the API did not answer. */
export function getProblem(e: unknown): ApiProblem {
  if (!e || typeof e !== 'object') return { fields: [] }
  return readProblem((e as ApiErrorLike).response?.data)
}

/** The sentence of an error body read with `fetch`, or the fallback. */
export function problemMessage(body: unknown, fallback: string): string {
  return readProblem(body).message || fallback
}

export function getErrorMessage(e: unknown, fallback = 'An error occurred'): string {
  // Only what the API chose to say, never a raw Error.message (may leak internals)
  return getProblem(e).message || fallback
}

/** The HTTP status the API answered with, when there was one. */
export function getErrorStatus(e: unknown): number | undefined {
  if (e && typeof e === 'object') return (e as ApiErrorLike).response?.status
  return undefined
}

/** The machine word the API named for the failure, when it named one. */
export function getErrorCode(e: unknown): string | undefined {
  return getProblem(e).code
}

/**
 * The state the API named in an error body (an assistant action's
 * `executed`, `expired`...). It is `actionStatus`: `status` in a problem
 * document is the HTTP status, a number. A string `status` is what the API
 * sent before that and is still read.
 */
export function getErrorBodyStatus(e: unknown): string | undefined {
  return getProblem(e).actionStatus
}

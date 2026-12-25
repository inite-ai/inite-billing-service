/** The shape an axios error carries. Only the API's own message is usable. */
interface ApiErrorLike {
  response?: { status?: number; data?: { message?: string; status?: unknown; actionStatus?: unknown } }
}

export function getErrorMessage(e: unknown, fallback = 'An error occurred'): string {
  if (e && typeof e === 'object') {
    // Only use API response message, never raw Error.message (may leak internals)
    return (e as ApiErrorLike).response?.data?.message || fallback
  }
  return fallback
}

/** The HTTP status the API answered with, when there was one. */
export function getErrorStatus(e: unknown): number | undefined {
  if (e && typeof e === 'object') return (e as ApiErrorLike).response?.status
  return undefined
}

/**
 * The state the API named in an error body (an assistant action's
 * `executed`, `expired`...). It is `actionStatus`: errors are RFC 9457
 * problem documents, whose `status` is the HTTP status, a number. A string
 * `status` is what the API sent before that and is still read.
 */
export function getErrorBodyStatus(e: unknown): string | undefined {
  if (!e || typeof e !== 'object') return undefined
  const data = (e as ApiErrorLike).response?.data
  if (typeof data?.actionStatus === 'string') return data.actionStatus
  return typeof data?.status === 'string' ? data.status : undefined
}

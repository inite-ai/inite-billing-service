import { NextResponse } from 'next/server'

const KINDS: Record<number, { type: string; title: string }> = {
  400: { type: 'bad-request', title: 'Bad request' },
  401: { type: 'unauthorized', title: 'Sign in required' },
  403: { type: 'forbidden', title: 'Forbidden' },
  404: { type: 'not-found', title: 'Not found' },
}

/**
 * A route handler's 4xx/5xx as `application/problem+json` (RFC 9457), in the
 * family's shape: `code` for a program, `detail` for a person, and `error` as
 * the same sentence, which this app's callers already read.
 */
export function problem(status: number, code: string, detail: string): NextResponse {
  const kind = KINDS[status] ?? (status >= 500 ? { type: 'internal', title: 'Server error' } : { type: 'bad-request', title: 'Request refused' })
  return NextResponse.json(
    { type: `https://inite.ai/api/problems/${kind.type}`, title: kind.title, status, detail, code, error: detail },
    { status, headers: { 'content-type': 'application/problem+json' } },
  )
}

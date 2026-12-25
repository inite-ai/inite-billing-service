import { HttpException } from '@nestjs/common';
import { requestContext, type RequestLike } from '../common/request-context';
import { emitSecurityEvent } from './emit';

const CODE = /^[a-z0-9_.:-]{1,48}$/;
const code = (value: unknown): string | null =>
  typeof value === 'string' && CODE.test(value) ? value : null;

function statusOf(exception: unknown): number | null {
  if (exception instanceof HttpException) return exception.getStatus();
  const status = (exception as { statusCode?: unknown } | null)?.statusCode;
  return typeof status === 'number' ? status : null;
}

/**
 * Why a request was refused, as a code: what the refusal itself carries
 * (`reason`, then its `error` or `code` word: `audience_not_first_party`,
 * `demo_read_only`, `access_policy_denied`, `insufficient_scope`), otherwise
 * what its status says. Nest's own 403 for a guard that answered `false`
 * (RolesGuard) is `role_required`.
 */
export function refusalReason(exception: unknown, status: 401 | 403): string {
  const body = exception instanceof HttpException ? exception.getResponse() : null;
  if (body && typeof body === 'object') {
    const said = body as Record<string, unknown>;
    const own = code(said.reason) ?? code(said.error) ?? code(said.code);
    if (own) return own;
    if (status === 403 && said.message === 'Forbidden resource') return 'role_required';
  }
  return status === 401 ? 'unauthenticated' : 'forbidden';
}

/**
 * Record a request answered 401 or 403 as `access.refused`. Called by every
 * exception filter. Nothing is written when the request's refusal is already
 * recorded by a more specific event (a rejected service key, a failed webhook
 * signature). `reason` is for a filter that knows it better than the
 * exception's body says. Never throws.
 */
export function recordHttpRefusal(
  exception: unknown,
  request?: RequestLike,
  reason?: string,
): void {
  try {
    const status = statusOf(exception);
    if (status !== 401 && status !== 403) return;
    if (requestContext.get()?.refusalRecorded) return;
    emitSecurityEvent({
      event: 'access.refused',
      reason: reason ?? refusalReason(exception, status),
      status,
      request,
    });
  } catch {
    // The answer matters more than the row about it.
  }
}

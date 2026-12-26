/**
 * Who is a platform operator of billing.
 *
 * `/v1/admin/*` and the assistant's admin tools act on the whole
 * installation: every product's keys, every customer's orders, the payment
 * rails. They used to open on `roles ∋ "admin"`. The identity provider also
 * writes a person's role in their *own organisation* into `roles`, so the
 * admin of any organisation, and the "manager" persona of a public product
 * demo, passed as an operator of billing.
 *
 * The signal is the one INITE Auth issues for its own operators and for
 * nobody else: `platform_role: "superadmin"` (set from the user's record,
 * never from a membership). A demo token is never an operator, whatever else
 * it carries. Absent, misspelt or of another type: not an operator.
 *
 * An operator is a person. The claim on a token whose subject is an OAuth
 * client acting as itself or an agent on its own identity (token-subject.ts)
 * is not honoured: the identity provider sets it from a user's record, so no
 * such token is issued, and one that appeared would open every operator
 * route to a credential nobody signed in with. This holds in every
 * access-policy mode. It is read where the token is (the strategy keeps
 * neither `platformRole` nor a platform role for such a token), so every
 * reader of the request's user sees the same answer.
 */

import { isDemoSession, isDemoToken } from './demo-session';
import { tokenSubjectKind } from './token-subject';

/** The value of `platform_role` that names a platform operator. */
export const PLATFORM_OPERATOR_ROLE = 'superadmin';

/** The entries of `roles` that mean power over the whole installation. */
export const PLATFORM_ROLES: readonly string[] = ['admin'];

interface OperatorClaims {
  sub?: unknown;
  platform_role?: unknown;
  demo?: unknown;
  org_id?: unknown;
  org?: unknown;
}

export { isDemoToken };

/** Whether verified token claims name a platform operator. */
export function isPlatformOperatorToken(claims: OperatorClaims): boolean {
  return (
    claims.platform_role === PLATFORM_OPERATOR_ROLE &&
    tokenSubjectKind(claims.sub) === 'person' &&
    !isDemoToken(claims)
  );
}

/**
 * The token's `roles` as billing uses them: an organisation role never
 * stands for a platform one. A platform role is kept only for an operator,
 * and an operator always has it, so every reader of `roles` (the guard, the
 * assistant, MCP) sees the same answer.
 */
export function effectiveRoles(claims: OperatorClaims & { roles?: unknown }): string[] {
  const roles = Array.isArray(claims.roles)
    ? claims.roles.filter((role): role is string => typeof role === 'string')
    : [];
  const own = roles.filter((role) => !PLATFORM_ROLES.includes(role));
  return isPlatformOperatorToken(claims) ? [...own, ...PLATFORM_ROLES] : own;
}

/** Whether the request's user (what a guard put on `req.user`) is a platform operator. */
export function isPlatformOperator(
  user:
    | { platformRole?: unknown; demo?: unknown; orgId?: unknown; isService?: unknown }
    | null
    | undefined,
): boolean {
  if (!user || user.isService) return false;
  return user.platformRole === PLATFORM_OPERATOR_ROLE && !isDemoSession(user);
}

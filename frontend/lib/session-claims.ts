/**
 * Who a token's claims say the caller is, told once for the middleware, the
 * client's session and the server's page gate.
 *
 * The operator is read as the API reads it (`src/auth/platform-operator.ts`):
 * `platform_role: "superadmin"` and not a demo session. An entry of `roles`
 * is not it: INITE Auth also writes a person's role in their own organisation
 * there.
 *
 * The claims are decoded, not verified: this app holds no signing key. What
 * they decide is which pages and links this app serves; every read and write
 * of billing data is decided by the API, which verifies the token.
 */
import { ACCOUNT, type Caller } from './access-policy'

/** The public demo's organisation, as INITE Auth seeds it in every installation. */
const DEMO_ORG_ID = 'a7a71c00-de00-4000-8000-000000000001'
const DEMO_ORG_COMPANY_ID = 'co_demo_atlantica'

const same = (value: unknown, id: string) => typeof value === 'string' && value.trim().toLowerCase() === id

export function isDemoClaims(claims: Record<string, unknown>): boolean {
  if (claims.demo !== undefined && claims.demo !== false) return true
  return same(claims.org_id, DEMO_ORG_ID) || same(claims.org, DEMO_ORG_COMPANY_ID)
}

export function isOperatorClaims(claims: Record<string, unknown>): boolean {
  return claims.platform_role === 'superadmin' && !isDemoClaims(claims)
}

/** The policy's caller for a signed-in person: an account, and the operator or not. */
export function callerOf(session: { operator: boolean } | null | undefined): Caller | null {
  return session ? { role: ACCOUNT, operator: session.operator } : null
}

/** The same for the session this app keeps (`role` is "ADMIN" for the operator alone). */
export function callerOfUser(user: { role: 'USER' | 'ADMIN' } | null | undefined): Caller | null {
  return callerOf(user ? { operator: user.role === 'ADMIN' } : null)
}

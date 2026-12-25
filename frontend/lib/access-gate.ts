/**
 * The gate over lib/access-policy.ts, without Next: lib/access.ts binds it to
 * the request's cookies and to next/navigation.
 */
import { may, type Action, type Role, type Section } from './access-policy'

const STATUS = { not_authenticated: 401, insufficient_role: 403, not_found: 404 } as const

/**
 *   not_authenticated  401  no session
 *   insufficient_role  403  signed in, and the policy does not open the section
 *   not_found          404  a tenant that is not this installation
 */
export type DenialCode = keyof typeof STATUS

/** Why a caller was refused. */
export class AccessDenied extends Error {
  readonly status: 401 | 403 | 404

  constructor(
    readonly code: DenialCode,
    readonly section: Section,
    readonly action: Action,
  ) {
    super(code)
    this.name = 'AccessDenied'
    this.status = STATUS[code]
  }
}

/** What `resolve` answers for a signed-in person; null when nobody is signed in. */
export interface ResolvedCaller<X> {
  /** null: there is no such tenant. */
  tenantId: string | null
  role: Role | null
  operator?: boolean
  /** A demo session: never the operator. */
  demo?: boolean
  session: X
}

/** What the gate hands the code it lets through. */
export interface AccessScope<X> {
  tenantId: string
  role: Role | null
  operator: boolean
  demo: boolean
  session: X
  /** For a link or a button beside the section: is that one open to this caller too? */
  may(section: Section, action?: Action): boolean
}

interface AccessOptions<X> {
  resolve(tenant: string): Promise<ResolvedCaller<X> | null>
  /** `redirect` and `notFound` of next/navigation: neither returns. */
  redirect(path: string): never
  notFound(): never
  /** Where a page sends a visitor with no session. */
  signIn: string
  /** Where a page sends a signed-in person the policy does not open the section to. */
  refused: string
}

export function createAccess<X>({ resolve, redirect, notFound, signIn, refused }: AccessOptions<X>) {
  /** Throws AccessDenied; the one decision every gate makes. */
  async function requireSection(section: Section, tenant: string, action: Action = 'read'): Promise<AccessScope<X>> {
    const who = await resolve(tenant)
    if (!who) throw new AccessDenied('not_authenticated', section, action)
    if (!who.tenantId) throw new AccessDenied('not_found', section, action)
    if (!may(section, who, action)) throw new AccessDenied('insufficient_role', section, action)
    return {
      tenantId: who.tenantId,
      role: who.role,
      operator: who.operator === true,
      demo: who.demo === true,
      session: who.session,
      may: (other, otherAction = 'read') => may(other, who, otherAction),
    }
  }

  /**
   * A page's first statement. No session goes to the sign-in, a person the
   * policy refuses goes to `refused`, another tenant is the not-found page.
   */
  async function page(section: Section, tenant: string): Promise<AccessScope<X>> {
    try {
      return await requireSection(section, tenant, 'read')
    } catch (error) {
      if (!(error instanceof AccessDenied)) throw error
      if (error.code === 'not_authenticated') return redirect(signIn)
      if (error.code === 'insufficient_role') return redirect(refused)
      return notFound()
    }
  }

  return { requireSection, page }
}

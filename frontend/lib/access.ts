/**
 * The server's gate for this app's pages (the INITE family's access model):
 *
 *   export default async function Page() {
 *     await access.page('prices', INSTALLATION)
 *     return <AdminPricesPage />
 *   }
 *
 * A layout is not rendered again on a navigation inside it, and a client
 * component cannot ask: a gated page is a server component that calls this
 * first and renders its client part. Server only.
 *
 * The session is the `access_token` cookie the sign-in routes set
 * (app/api/auth/token, /refresh), the same source the middleware reads.
 */
import { cookies } from 'next/headers'
import { notFound, redirect } from 'next/navigation'
import { createAccess } from './access-gate'
import { ACCOUNT, INSTALLATION } from './access-policy'
import { decodeJWT, isJWTExpired } from './pkce'
import { isDemoClaims, isOperatorClaims } from './session-claims'

export { INSTALLATION }

export interface ServerSession {
  id: string
  operator: boolean
  demo: boolean
}

export async function serverSession(): Promise<ServerSession | null> {
  const token = (await cookies()).get('access_token')?.value
  if (!token || isJWTExpired(token)) return null
  const claims = decodeJWT(token)
  if (!claims || typeof claims.sub !== 'string' || !claims.sub) return null
  return { id: claims.sub, operator: isOperatorClaims(claims), demo: isDemoClaims(claims) }
}

export const access = createAccess<ServerSession>({
  async resolve(tenant) {
    const session = await serverSession()
    if (!session) return null
    if (tenant !== INSTALLATION) return { session, tenantId: null, role: null }
    return { session, tenantId: INSTALLATION, role: ACCOUNT, operator: session.operator, demo: session.demo }
  },
  redirect,
  notFound,
  signIn: '/login',
  // As the middleware answers a signed-in person who asks for the console.
  refused: '/dashboard',
})

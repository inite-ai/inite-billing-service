/**
 * Authentication middleware helpers
 *
 * NOTE: The JWT decode here is used for routing/UX decisions only (e.g.,
 * redirecting unauthenticated users to login, or showing admin routes).
 * It does NOT constitute server-side auth validation. All actual
 * authorization is enforced by the backend, which properly validates
 * JWT signatures. This client-side decode is acceptable for middleware
 * routing because the worst case is a UX mismatch, not a security bypass.
 */

import { may, sectionOfPath } from '../access-policy';
import { decodeJWT, isJWTExpired } from '../pkce';
import { callerOfUser, isOperatorClaims } from '../session-claims';

export interface UserToken {
  id: string;
  email: string;
  name: string;
  role: 'USER' | 'ADMIN';
}

function parseCookies(cookieHeader: string): Record<string, string> {
  return Object.fromEntries(
    cookieHeader.split(';').map(c => {
      const [key, ...rest] = c.trim().split('=');
      return [key, rest.join('=')];
    })
  );
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export async function getUserToken(request: Request): Promise<UserToken | null> {
  const cookieHeader = request.headers.get('cookie');
  let accessTokenFromCookie = null;

  if (cookieHeader) {
    const cookies = parseCookies(cookieHeader);
    accessTokenFromCookie = cookies['access_token'] || null;
  }

  const authHeader = request.headers.get('authorization');
  const accessTokenFromHeader = authHeader?.startsWith('Bearer ')
    ? authHeader.substring(7)
    : null;

  const accessToken = accessTokenFromCookie || accessTokenFromHeader;

  if (!accessToken) {
    return null;
  }

  if (isJWTExpired(accessToken)) {
    return null;
  }

  const decoded = decodeJWT(accessToken);
  if (!decoded) {
    return null;
  }

  const isAdmin = isOperatorClaims(decoded);

  // Claims are whatever the issuer put there, so each one is checked rather
  // than asserted. A token with no subject is not a session.
  const id = asString(decoded.sub);
  if (!id) {
    return null;
  }

  return {
    id,
    email: asString(decoded.email) ?? '',
    name: asString(decoded.name) ?? '',
    role: isAdmin ? 'ADMIN' : 'USER',
  };
}

export function shouldRedirectFromAuth(token: UserToken | null): boolean {
  return token !== null;
}

export function getUserDestination(token: UserToken): string {
  if (token.role === 'ADMIN') {
    return '/admin';
  }
  return '/dashboard';
}

// Routes that handle auth on the client side (auto-trigger OAuth if needed)
export const CLIENT_AUTH_ROUTES = ['/checkout'];

/**
 * Whether the policy opens the path's section to the caller. A convenience
 * for the address bar: the page asks again for itself (lib/access.ts).
 */
export function checkRouteAccess(
  token: UserToken | null,
  pathname: string
): { allowed: boolean; redirectTo?: string } {
  const section = sectionOfPath(pathname);

  if (!section) {
    return { allowed: true };
  }

  if (!token) {
    return { allowed: false, redirectTo: `/login?returnTo=${encodeURIComponent(pathname)}` };
  }

  if (!may(section, callerOfUser(token))) {
    return { allowed: false, redirectTo: '/dashboard' };
  }

  return { allowed: true };
}

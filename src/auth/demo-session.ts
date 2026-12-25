import { ForbiddenException } from '@nestjs/common';

/**
 * The public demo of the INITE products: one organisation, shared by every
 * visitor, whose people sign in without a password. A demo session may read
 * billing; it never writes to it, and never touches a wallet.
 *
 * The organisation is the same row in every installation of the family (INITE
 * Auth seeds it under this id), so it is a constant here as it is there, not
 * a setting.
 */
export const DEMO_ORG_ID = 'a7a71c00-de00-4000-8000-000000000001';
/** The same organisation as the `org` claim names it. */
export const DEMO_ORG_COMPANY_ID = 'co_demo_atlantica';

/** The `error` of every refusal below. */
export const DEMO_READ_ONLY = 'demo_read_only';

interface DemoClaims {
  demo?: unknown;
  org_id?: unknown;
  org?: unknown;
}

const same = (value: unknown, id: string) =>
  typeof value === 'string' && value.trim().toLowerCase() === id;

/**
 * A token of a demo persona: anything but an absent or `false` `demo` claim,
 * or a token of the demo organisation whether or not it carries the claim.
 */
export function isDemoToken(claims: DemoClaims): boolean {
  if (claims.demo !== undefined && claims.demo !== false) return true;
  return same(claims.org_id, DEMO_ORG_ID) || same(claims.org, DEMO_ORG_COMPANY_ID);
}

type MaybeDemo = { demo?: unknown; orgId?: unknown; isService?: unknown } | null | undefined;

/** Whether the request's user (what a guard put on `req.user`) is a demo session. */
export function isDemoSession(user: MaybeDemo): boolean {
  if (!user || user.isService) return false;
  return (user.demo !== undefined && user.demo !== false) || same(user.orgId, DEMO_ORG_ID);
}

const READS = new Set(['GET', 'HEAD', 'OPTIONS']);

export function demoRefusal(): ForbiddenException {
  return new ForbiddenException({
    statusCode: 403,
    error: DEMO_READ_ONLY,
    message: 'A demo session is read-only',
  });
}

/** Refuses a demo session altogether. */
export function refuseDemo(user: MaybeDemo): void {
  if (isDemoSession(user)) throw demoRefusal();
}

/**
 * Refuses a demo session on anything but a read. A request whose method
 * cannot be told is not a read.
 */
export function refuseDemoWrite(user: MaybeDemo, request: { method?: unknown } | undefined): void {
  if (!isDemoSession(user)) return;
  const method = typeof request?.method === 'string' ? request.method.toUpperCase() : '';
  if (!READS.has(method)) throw demoRefusal();
}

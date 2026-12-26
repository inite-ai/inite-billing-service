/**
 * `ai.inite/paid-calls` on the wire: the names and numbers of the extension,
 * the shapes a request and a refusal carry, and how a request is read (what
 * the client declared, which methods it speaks, the spend it authorised).
 * Nothing here builds an answer or computes a hash.
 */

// Experimental FSIG #20 lookup. The existing paid-calls operationKey is the lookup key.
export const CALL_OUTCOME = 'io.github.kingyewchoo/call-outcome';
export const GET_OUTCOME = 'io.github.kingyewchoo/get-outcome';
export const PAID_CALLS = 'ai.inite/paid-calls';

/** Credits have no currency: the unit is the gateway's own, under its own name. */
export const CREDIT_UNIT = 'ai.inite/credit';
export const PAYMENT_REQUIRED = -32402;
export const INVALID_PARAMS = -32602;
export const MCP_VERSION = '2026-07-28';
export const PROTOCOL_VERSION = 'io.modelcontextprotocol/protocolVersion';
export const CLIENT_CAPABILITIES = 'io.modelcontextprotocol/clientCapabilities';

export type Basis = 'fixed' | 'max';

export interface Amount {
  amount: string;
  unit: string;
}

export interface Authorization {
  /** Whole credits: the ledger has no fractions, so a fractional ceiling is rounded down. */
  maxCredits: number;
  /** `max.amount` as it was written, for a method that does not count in credits. */
  max: string;
  unit: string;
  operationKey: string;
  method: string;
  /** The terms the caller says it pays under, when it names them. */
  termsHash?: string;
  /** `nonce`: the caller says its x402 payment's nonce is `boundNonce` of those terms and this key. */
  binding?: 'nonce';
}

export type RefusalReason =
  | 'payment_required'
  | 'over_max'
  | 'insufficient_funds'
  | 'unsupported_method'
  | 'unit_mismatch'
  | 'terms_changed';

export const credits = (n: number): Amount => ({ amount: String(n), unit: CREDIT_UNIT });

/** What a method other than `prepaid` adds to the terms: x402's own requirements, in its unit. */
export interface X402Terms {
  /** Built from the same offer used for accepts and the signed terms. */
  required?: (error?: string) => Record<string, unknown>;
  unit: string;
  accepts: Record<string, unknown>;
}

export const record = (v: unknown): Record<string, any> | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, any>) : null;

// Negotiate afresh for each modern request. A client with no method list
// still gets the full catalogue, as do older hosts.
export function x402Only(request: any): boolean {
  const meta = request?.params?._meta;
  const methods = meta?.[CLIENT_CAPABILITIES]?.extensions?.[PAID_CALLS]?.methods;
  return (
    meta?.[PROTOCOL_VERSION] === MCP_VERSION &&
    Array.isArray(methods) &&
    methods.includes('x402') &&
    !methods.includes('prepaid')
  );
}

export function capability({
  x402Unit,
  keyLifetime = KEY_LIFETIME_SECONDS,
  prepaid,
}: {
  x402Unit: string | null;
  keyLifetime?: number;
  prepaid: boolean;
}) {
  const methods = prepaid ? ['prepaid'] : [];
  const units = prepaid ? [CREDIT_UNIT] : [];
  if (x402Unit) {
    methods.push('x402');
    units.push(x402Unit);
  }
  return { methods, units, keyLifetime, ...(x402Unit ? { bindings: ['nonce'] } : {}) };
}

/** The least time a charged key is remembered and refused, unless configured. */
export const KEY_LIFETIME_SECONDS = 24 * 3600;

/**
 * Did the client say, on this request, that it speaks the extension?
 * The gateway keeps no session, so a declaration made once at `initialize`
 * (protocol 2025-11-25 and earlier) is not remembered: such a client gets the
 * gateway as it was.
 */
export function declared(payload: any): boolean {
  const meta = record(payload?.params?._meta);
  const perRequest = record(record(meta?.[CLIENT_CAPABILITIES])?.extensions);
  if (perRequest && PAID_CALLS in perRequest) return true;
  if (payload?.method !== 'initialize') return false;
  const atInitialize = record(record(payload?.params?.capabilities)?.extensions);
  return Boolean(atInitialize && PAID_CALLS in atInitialize);
}

/**
 * The spend the client authorised on this request: absent (null), malformed
 * (a message), or usable. An amount is a decimal string; a number is refused
 * rather than rounded, because a float is how a ceiling stops meaning what
 * its writer meant.
 */
export function authorization(payload: any): Authorization | null | { invalid: string } {
  const meta = record(payload?.params?._meta);
  if (!meta || !(PAID_CALLS in meta)) return null;
  const given = record(meta[PAID_CALLS]);
  if (!given) return { invalid: `${PAID_CALLS} must be an object.` };
  const max = record(given.max);
  if (!max || typeof max.amount !== 'string' || !/^\d+(\.\d+)?$/.test(max.amount)) {
    return { invalid: 'max.amount must be a decimal string.' };
  }
  if (typeof max.unit !== 'string' || !max.unit) return { invalid: 'max.unit is required.' };
  if ('idempotencyKey' in given) return { invalid: 'Send only operationKey for this purchase.' };
  const key = given.operationKey;
  if (typeof key !== 'string' || key.length < 1 || key.length > 128) {
    return { invalid: 'operationKey must be a string of 1 to 128 characters.' };
  }
  if (given.method !== undefined && typeof given.method !== 'string') {
    return { invalid: 'method must be a string.' };
  }
  if (given.termsHash !== undefined && !/^[0-9a-f]{64}$/.test(String(given.termsHash))) {
    return { invalid: 'termsHash is 64 lowercase hexadecimal characters.' };
  }
  if (given.binding !== undefined && given.binding !== 'nonce') {
    return { invalid: 'binding, when given, is "nonce".' };
  }
  if (given.binding && !given.termsHash) {
    return { invalid: 'binding names the terms the payment is bound to: send termsHash with it.' };
  }
  const whole = max.amount.split('.')[0];
  return {
    // Longer than any balance can be is still a valid ceiling, and still above every price.
    maxCredits: whole.length > 15 ? Number.MAX_SAFE_INTEGER : parseInt(whole, 10),
    max: max.amount,
    unit: max.unit,
    operationKey: key,
    method: given.method ?? 'prepaid',
    ...(given.termsHash ? { termsHash: given.termsHash as string } : {}),
    ...(given.binding ? { binding: 'nonce' as const } : {}),
  };
}

export function modernTool(request: any): boolean {
  return (
    request?.method === 'tools/call' && request.params?._meta?.[PROTOCOL_VERSION] === MCP_VERSION
  );
}

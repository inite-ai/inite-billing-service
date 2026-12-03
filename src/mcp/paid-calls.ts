/**
 * The `ai.inite/paid-calls` MCP extension, as the gateway speaks it: a tool
 * states its price, the client authorises a spend with a ceiling, a call that
 * is not paid for is refused with the terms, and the result says what was
 * charged. Draft: github.com/inite-ai/mcp-metered-execution, seps/0000-paid-calls.md.
 *
 * WHY. Without it an agent's host has no common way to cap what a call may
 * cost or to read back what it did cost: the limit lives in each wallet and
 * the charge in each server's own log. The ceiling on the request and the
 * statement on the result are things a host can enforce and total for any
 * server.
 *
 * Only for a client that declared the extension on the request. Everyone else
 * gets the gateway exactly as it was. This file holds the wire shapes and
 * nothing that moves money; the order of operations is mcp-proxy.service.ts.
 */
import { createHash } from 'node:crypto';

export const PAID_CALLS = 'ai.inite/paid-calls';
/** Credits have no currency: the unit is the gateway's own, under its own name. */
export const CREDIT_UNIT = 'ai.inite/credit';
export const PAYMENT_REQUIRED = -32402;
const INVALID_PARAMS = -32602;
const CLIENT_CAPABILITIES = 'io.modelcontextprotocol/clientCapabilities';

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
  idempotencyKey: string;
  method: string;
}

export type RefusalReason =
  'payment_required' | 'over_max' | 'insufficient_funds' | 'unsupported_method' | 'unit_mismatch';

const credits = (n: number): Amount => ({ amount: String(n), unit: CREDIT_UNIT });

/** What a method other than `prepaid` adds to the terms: x402's own requirements, in its unit. */
export interface X402Terms {
  unit: string;
  accepts: Record<string, unknown>;
}

const record = (v: unknown): Record<string, any> | null =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, any>) : null;

/** What the gateway advertises for a server that charges per call. */
export function capability(
  x402Unit?: string | null,
  keyLifetime = KEY_LIFETIME_SECONDS,
): Record<string, unknown> {
  return x402Unit
    ? { units: [CREDIT_UNIT, x402Unit], methods: ['prepaid', 'x402'], keyLifetime }
    : { units: [CREDIT_UNIT], methods: ['prepaid'], keyLifetime };
}

/** How long a key answers for the call it was charged for, unless configured. */
export const KEY_LIFETIME_SECONDS = 24 * 3600;

/** Keys sorted, no whitespace: the same value always gives the same text. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((v) => canonical(v ?? null)).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

/**
 * What a call paid from the balance is, in one digest. A key stands for one
 * call: the same key with another tool or other arguments is another call,
 * and must not ride on the first one's charge.
 */
export function callDigest(call: { server: string; tool: string | null; arguments: unknown }) {
  return createHash('sha256')
    .update(canonical({ server: call.server, tool: call.tool, arguments: call.arguments ?? {} }))
    .digest('hex');
}

/** A charge found under a key: what was recorded with it, and when. */
export type Earlier = { metadata: Record<string, any>; createdAt: Date };

/**
 * May a call repeat under a key that was already charged? Null when it may;
 * otherwise why not. Without this a charged key was a free pass: for any call
 * to the server, for as long as the ledger row lived.
 *
 * A charge made before digests were recorded has none, and is honoured for
 * its lifetime as it was.
 */
export function repeatRefused(
  earlier: Earlier,
  digest: string,
  lifetimeSeconds: number,
  now = new Date(),
): string | null {
  const recorded = earlier.metadata?.callDigest;
  if (typeof recorded === 'string' && recorded !== digest) {
    return 'this idempotencyKey was used for another call; a new call needs a new key';
  }
  if (now.getTime() - earlier.createdAt.getTime() > lifetimeSeconds * 1000) {
    return 'this idempotencyKey is too old to repeat; a new call needs a new key';
  }
  return null;
}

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
  const key = given.idempotencyKey;
  if (typeof key !== 'string' || key.length < 1 || key.length > 128) {
    return { invalid: 'idempotencyKey must be a string of 1 to 128 characters.' };
  }
  if (given.method !== undefined && typeof given.method !== 'string') {
    return { invalid: 'method must be a string.' };
  }
  const whole = max.amount.split('.')[0];
  return {
    // Longer than any balance can be is still a valid ceiling, and still above every price.
    maxCredits: whole.length > 15 ? Number.MAX_SAFE_INTEGER : parseInt(whole, 10),
    max: max.amount,
    unit: max.unit,
    idempotencyKey: key,
    method: given.method ?? 'prepaid',
  };
}

function error(id: unknown, code: number, message: string, data: Record<string, unknown>): string {
  return JSON.stringify({ jsonrpc: '2.0', id: id ?? null, error: { code, message, data } });
}

export function invalidPayment(id: unknown, why: string): string {
  return error(id, INVALID_PARAMS, 'Invalid params', { reason: 'invalid_payment', detail: why });
}

/** The refusal: the terms in force now, and what would be accepted. */
export function refusal(
  id: unknown,
  reason: RefusalReason,
  terms: {
    cost: number;
    balance?: number;
    topUpUrl?: string | null;
    x402Url?: string | null;
    /** The call can also be paid directly by x402, on these terms. */
    x402?: X402Terms | null;
    /** The price in the unit the caller asked in, when that is not credits. */
    price?: Amount;
    /** `max` when the price is a ceiling and the charge is what the call used. */
    basis?: Basis;
  },
): string {
  const prepaid: Record<string, unknown> = { method: 'prepaid' };
  if (terms.balance !== undefined) prepaid.balance = credits(terms.balance);
  if (terms.topUpUrl) prepaid.topUpUrl = terms.topUpUrl;
  // The same top-up, payable by a wallet without a person: an x402 URL that
  // answers 402 with terms in USDC and takes the payment on the retry.
  if (terms.x402Url) prepaid.x402Url = terms.x402Url;
  return error(id, PAYMENT_REQUIRED, 'Payment required', {
    reason,
    price: terms.price ?? credits(terms.cost),
    basis: terms.basis ?? 'fixed',
    accepts: terms.x402 ? [prepaid, { method: 'x402', ...terms.x402.accepts }] : [prepaid],
  });
}

/**
 * Rewrite one JSON-RPC answer of the upstream, or leave it as it came.
 * Anything that is not a single JSON message with a result (an SSE stream, a
 * batch, an error) is returned untouched: the gateway adds its statement where
 * it can do so without guessing at somebody else's bytes.
 */
function withResult(body: string, change: (result: Record<string, any>) => void): string {
  let message: any;
  try {
    message = JSON.parse(body);
  } catch {
    return body;
  }
  const result = record(message?.result);
  if (!result) return body;
  change(result);
  return JSON.stringify(message);
}

/** `initialize` / `server/discover`: the server charges, and says so. */
export function advertise(body: string, x402Unit?: string | null, keyLifetime?: number): string {
  return withResult(body, (result) => {
    const capabilities = record(result.capabilities) ?? (result.capabilities = {});
    const extensions = record(capabilities.extensions) ?? (capabilities.extensions = {});
    extensions[PAID_CALLS] = capability(x402Unit, keyLifetime);
  });
}

/** `tools/list`: each tool carries what a call of it costs. */
export function priceTools(
  body: string,
  costOf: (tool: string | null) => number,
  basis: Basis = 'fixed',
): string {
  return withResult(body, (result) => {
    if (!Array.isArray(result.tools)) return;
    for (const tool of result.tools) {
      const t = record(tool);
      if (!t) continue;
      const meta = record(t._meta) ?? (t._meta = {});
      meta[PAID_CALLS] = {
        price: credits(costOf(typeof t.name === 'string' ? t.name : null)),
        basis,
        // The gateway cannot tell an operator's refusal from its answer: a
        // result is charged whether or not it says `isError`.
        chargesErrors: true,
      };
    }
  });
}

/** The charge statement on a result. */
export function statement(
  body: string,
  charge: { credits: number; chargeId: string | null; replayed: boolean },
): string {
  return withResult(body, (result) => {
    const meta = record(result._meta) ?? (result._meta = {});
    meta[PAID_CALLS] = {
      charged: credits(charge.credits),
      ...(charge.chargeId ? { chargeId: charge.chargeId } : {}),
      method: 'prepaid',
      replayed: charge.replayed,
    };
  });
}

/**
 * An unpaid or wrongly paid call of the `x402` method, in x402's own form for
 * MCP: a tool result with `isError`, the `PaymentRequired` object both as
 * structured content and as text. A client written for x402 alone reads it.
 */
export function x402Required(
  id: unknown,
  required: Record<string, unknown>,
  response?: Record<string, unknown>,
): string {
  return JSON.stringify({
    jsonrpc: '2.0',
    id: id ?? null,
    result: {
      isError: true,
      structuredContent: required,
      content: [{ type: 'text', text: JSON.stringify(required) }],
      ...(response ? { _meta: { 'x402/payment-response': response } } : {}),
    },
  });
}

/** The statement and x402's settlement answer on a result paid by x402. */
export function x402Statement(
  body: string,
  charge: {
    amount: string;
    unit: string;
    chargeId: string | null;
    replayed: boolean;
    response: Record<string, any>;
    confirmed: boolean;
  },
): string {
  return withResult(body, (result) => {
    const meta = record(result._meta) ?? (result._meta = {});
    meta['x402/payment-response'] = charge.response;
    meta[PAID_CALLS] = {
      charged: { amount: charge.amount, unit: charge.unit },
      ...(charge.chargeId ? { chargeId: charge.chargeId } : {}),
      method: 'x402',
      replayed: charge.replayed,
      settlement: {
        transaction: charge.response.transaction,
        network: charge.response.network,
        payer: charge.response.payer,
        ...(charge.confirmed ? {} : { status: 'confirming' }),
      },
    };
  });
}

/**
 * What a call used, as the operator's server says in its own result:
 * `_meta["ai.inite/paid-calls"].usage`, whole credits. Read only for a server
 * whose prices are ceilings. The answer can lower the charge and never raise
 * it: anything missing, malformed or above the price is the price.
 */
export function usedCredits(body: string, price: number): number {
  try {
    const usage = record(record(record(JSON.parse(body)?.result)?._meta)?.[PAID_CALLS])?.usage;
    const u = record(usage);
    if (!u || u.unit !== CREDIT_UNIT || typeof u.amount !== 'string') return price;
    if (!/^\d{1,9}$/.test(u.amount)) return price;
    return Math.min(parseInt(u.amount, 10), price);
  } catch {
    return price;
  }
}

/** A 200 that carries a JSON-RPC error is a call that did not happen: it is not charged. */
export function isJsonRpcError(body: string): boolean {
  try {
    const message = JSON.parse(body);
    return Boolean(record(message)?.error);
  } catch {
    return false;
  }
}

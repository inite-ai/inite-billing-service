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

// Experimental FSIG #20 lookup. The existing paid-calls operationKey is the lookup key.
export const CALL_OUTCOME = 'io.github.kingyewchoo/call-outcome';
export const GET_OUTCOME = 'io.github.kingyewchoo/get-outcome';
export const PAID_CALLS = 'ai.inite/paid-calls';
/** Credits have no currency: the unit is the gateway's own, under its own name. */
export const CREDIT_UNIT = 'ai.inite/credit';
export const PAYMENT_REQUIRED = -32402;
const INVALID_PARAMS = -32602;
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

const record = (v: unknown): Record<string, any> | null =>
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
 * Keys sorted by UTF-16 code units, no whitespace, strings and numbers as
 * ECMAScript writes them: for a value parsed from JSON this is RFC 8785 (JCS).
 */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((v) => canonical(v ?? null)).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

/** A UTF-16 surrogate without its other half. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/**
 * Whether JSON text names one value to every parser (RFC 7493, I-JSON). Three
 * kinds of text pass `JSON.parse` and change on the way in, so a hash over the
 * parsed value would no longer name one answer:
 *
 * - an integer written out beyond 2^53 - 1 (`…7890` and `…7891` are read as
 *   the same double, so one receipt would cover either answer);
 * - a name used twice in one object (which use wins depends on the parser);
 * - a string with a lone surrogate (it has no UTF-8 form, and no RFC 8785 text).
 *
 * The gateway does not sign a `resultHash` over such a result.
 */
export function hashable(text: string): boolean {
  let at = 0;
  const space = () => {
    while (at < text.length && ' \t\n\r'.includes(text[at])) at++;
  };
  const string = (): string | null => {
    const from = at++;
    while (at < text.length && text[at] !== '"') at += text[at] === '\\' ? 2 : 1;
    if (at >= text.length) return null;
    let value: unknown;
    try {
      value = JSON.parse(text.slice(from, ++at));
    } catch {
      return null;
    }
    return typeof value === 'string' && !LONE_SURROGATE.test(value) ? value : null;
  };
  const value = (): boolean => {
    space();
    const c = text[at];
    if (c === '"') return string() !== null;
    if (c === '{') {
      const names = new Set<string>();
      at++;
      for (space(); text[at] !== '}'; space()) {
        if (at >= text.length) return false;
        if (names.size && text[at++] !== ',') return false;
        space();
        if (text[at] !== '"') return false;
        const name = string();
        if (name === null || names.has(name)) return false;
        names.add(name);
        space();
        if (text[at++] !== ':' || !value()) return false;
      }
      at++;
      return true;
    }
    if (c === '[') {
      at++;
      let some = false;
      for (space(); text[at] !== ']'; space()) {
        if (at >= text.length) return false;
        if (some && text[at++] !== ',') return false;
        some = true;
        if (!value()) return false;
      }
      at++;
      return true;
    }
    const token = /^(-?\d+(\.\d+)?([eE][+-]?\d+)?|true|false|null)/.exec(text.slice(at, at + 400));
    if (!token) return false;
    if (/^-?\d+$/.test(token[0]) && !Number.isSafeInteger(Number(token[0]))) return false;
    at += token[0].length;
    return true;
  };
  if (!value()) return false;
  space();
  return at === text.length;
}

/**
 * What a call paid from the balance is, in one digest: the server, the method
 * and everything the caller asked for. `_meta` is left out: it carries the
 * authorization and the caller's own bookkeeping, not the call.
 */
export function callDigest(call: { server: string; method: string; params: unknown }) {
  const { _meta: _left, ...asked } = record(call.params) ?? {};
  return createHash('sha256')
    .update(canonical({ server: call.server, method: call.method, params: asked }))
    .digest('hex');
}

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

/**
 * What one way of paying for one call costs, as an object the payer can name
 * by its hash. Every member is a string.
 *
 * WHY. A ceiling says how much the caller will pay at most; it does not say
 * for what. A caller that names the terms it read, by `termsHash`, is refused
 * when the price, the payee or the call is no longer what it read, instead of
 * being charged whatever is in force. The object and the hash are the ones
 * the MCP Financial Services interest group is working out for proof of
 * payment (financial-services-interest-group issue 22): SHA-256 over the JCS
 * text of `terms`, so a host can check a server it was not built for.
 *
 * The gateway keeps no terms between requests. They hold no time and nothing
 * random, so the same call at the same price gives the same terms again, and
 * a changed price gives another hash.
 */
export interface Terms {
  tool: string;
  argumentsHash: string;
  amount: string;
  currency: string;
  payee: string;
  termsId: string;
  /** Present, as `max`, when the amount is a ceiling and the charge is what the call used. */
  basis?: 'max';
}

export interface Stated {
  method: string;
  terms: Terms;
  termsHashAlg: 'sha-256-jcs';
  termsHash: string;
  /** The gateway's signature under these terms (signed-terms.ts), where it has a key to sign with. */
  offer?: { format: 'jws'; signature: string };
}

export const termsHash = (terms: unknown) => sha256(canonical(terms));

/**
 * The nonce of an x402 payment that is bound to terms: SHA-256 over the JCS
 * text of `{ operationKey, termsHash }`, as 32 bytes.
 *
 * What a payer signs in x402 names an amount and a payee and nothing about
 * the tool or its arguments, so a `termsHash` beside the payment is only the
 * server's word. The nonce is 32 opaque bytes the payer also signs. Set to
 * this, the payer's own signature covers the terms, and the chain's record of
 * the spent nonce says which terms a transfer paid for. The key is in it so
 * that buying the same thing twice is two nonces, a retry of one purchase is
 * one, and the terms cannot be worked out from the public nonce by trying
 * candidates.
 */
export const boundNonce = (hash: string, operationKey: string): `0x${string}` =>
  `0x${sha256(canonical({ operationKey, termsHash: hash }))}`;

export function termsOf(call: {
  method: string;
  /** `prepaid` or `x402`. */
  pays: string;
  tool: string | null;
  params: unknown;
  price: Amount;
  payee: string;
  basis?: Basis;
}): Stated {
  const params = record(call.params) ?? {};
  // A tool call is its tool and its arguments. Any other priced request is
  // its method and everything it asked for.
  const { _meta: _left, ...asked } = params;
  const body = {
    tool: call.tool ?? call.method,
    argumentsHash: `sha256:${sha256(canonical(call.tool ? (params.arguments ?? {}) : asked))}`,
    amount: call.price.amount,
    currency: call.price.unit,
    payee: call.payee,
    ...(call.basis === 'max' ? { basis: 'max' as const } : {}),
  };
  const terms: Terms = { ...body, termsId: `t-${sha256(canonical(body)).slice(0, 16)}` };
  return { method: call.pays, terms, termsHashAlg: 'sha-256-jcs', termsHash: termsHash(terms) };
}

/** A charge found under a key: what was recorded with it, how much, and when. */
export type Earlier = { metadata: Record<string, any>; createdAt: Date; amount?: number };

/**
 * A key pays for one call, once. A key that already carries a charge opens
 * nothing: not another call, and not the same one again, because the gateway
 * does not keep answers and running the tool a second time for one price is
 * free use of it. The caller is told what the key was charged, so a client
 * that lost the first answer knows it was not charged twice.
 */
export function keyUsed(id: unknown, earlier: Earlier, digest: string, charged?: Amount): string {
  const recorded = earlier.metadata?.callDigest;
  const same = typeof recorded === 'string' && recorded === digest;
  const paidFor = charged ?? (earlier.amount !== undefined ? credits(earlier.amount) : undefined);
  return error(id, INVALID_PARAMS, 'Invalid params', {
    reason: 'key_used',
    detail: same
      ? 'this operationKey already paid for this call; the answer is not kept, a new call needs a new key'
      : 'this operationKey already paid for another call; a new call needs a new key',
    sameCall: same,
    ...(same && paidFor ? { charged: paidFor, chargedAt: earlier.createdAt.toISOString() } : {}),
  });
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

function error(id: unknown, code: number, message: string, data: Record<string, unknown>): string {
  return JSON.stringify({ jsonrpc: '2.0', id: id ?? null, error: { code, message, data } });
}

export function invalidPayment(id: unknown, why: string): string {
  return error(id, INVALID_PARAMS, 'Invalid params', { reason: 'invalid_payment', detail: why });
}

/** The refusal: the terms in force now, and what would be accepted. */
export function refusal(
  request: any,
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
    /** The same terms, one object for each way of paying, each with its hash. */
    stated?: Stated[];
  },
): string {
  // A wallet that only speaks x402 must see the payable asset throughout
  // the response, including the metadata used to verify the signed offer.
  if (modernTool(request) && x402Only(request)) {
    const x402 = terms.x402;
    if (!x402) {
      const unavailable = { reason: 'unsupported_method', accepts: [] };
      return toolRefusal(request.id, unavailable, { [PAID_CALLS]: unavailable });
    }
    const quote = {
      reason,
      price: { amount: x402.accepts.amount, unit: x402.unit },
      basis: terms.basis ?? 'fixed',
      accepts: [{ method: 'x402', ...x402.accepts }],
      terms: terms.stated?.filter((row) => row.method === 'x402'),
    };
    return toolRefusal(request.id, x402.required?.() ?? quote, { [PAID_CALLS]: quote });
  }
  const prepaid: Record<string, unknown> = { method: 'prepaid' };
  if (terms.balance !== undefined) prepaid.balance = credits(terms.balance);
  if (terms.topUpUrl) prepaid.topUpUrl = terms.topUpUrl;
  // The same top-up, payable by a wallet without a person: an x402 URL that
  // answers 402 with terms in USDC and takes the payment on the retry.
  if (terms.x402Url) prepaid.x402Url = terms.x402Url;
  const id = request.id;
  const challenge = {
    reason,
    price: terms.price ?? credits(terms.cost),
    basis: terms.basis ?? 'fixed',
    accepts: terms.x402 ? [prepaid, { method: 'x402', ...terms.x402.accepts }] : [prepaid],
    ...(terms.stated?.length ? { terms: terms.stated } : {}),
  };
  // Older hosts dispatch by error code. Only the modern tools/call profile
  // consumes a CallToolResult. A capability alone never authorizes a debit.
  if (!modernTool(request)) return error(id, PAYMENT_REQUIRED, 'Payment required', challenge);
  const methods = request.params._meta[CLIENT_CAPABILITIES]?.extensions?.[PAID_CALLS]?.methods;
  const x402 = Array.isArray(methods) && methods.includes('x402') && terms.x402?.required;
  const content = x402 ? x402() : challenge;
  return toolRefusal(id, content, { [PAID_CALLS]: challenge });
}

export function modernTool(request: any): boolean {
  return (
    request?.method === 'tools/call' && request.params?._meta?.[PROTOCOL_VERSION] === MCP_VERSION
  );
}

function toolRefusal(
  id: unknown,
  content: Record<string, unknown>,
  meta: Record<string, unknown>,
): string {
  return JSON.stringify({
    jsonrpc: '2.0',
    id: id ?? null,
    result: {
      resultType: 'complete',
      isError: true,
      structuredContent: content,
      content: [{ type: 'text', text: JSON.stringify(content) }],
      _meta: meta,
    },
  });
}

/**
 * The JSON-RPC response in an upstream's answer, and how to put a changed one
 * back. The answer is either one JSON message or an SSE stream (the gateway
 * asks for both, as MCP's HTTP transport has it) in which one event carries
 * the response; the stream's other events are left as they came.
 */
function locate(body: string): { message: any; put: (message: any) => string } | null {
  try {
    const message = JSON.parse(body);
    if (record(message)) return { message, put: (m) => JSON.stringify(m) };
    return null;
  } catch {
    // Not one JSON message: read it as a stream of events.
  }
  const events = body.split(/\r?\n\r?\n/);
  for (let i = events.length - 1; i >= 0; i--) {
    const lines = events[i].split(/\r?\n/);
    const data = lines
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).replace(/^ /, ''))
      .join('\n');
    if (!data) continue;
    let message: any;
    try {
      message = JSON.parse(data);
    } catch {
      continue;
    }
    const m = record(message);
    if (!m || !('result' in m || 'error' in m)) continue;
    return {
      message,
      put: (changed) => {
        const kept = lines.filter((l) => !l.startsWith('data:'));
        const copy = [...events];
        copy[i] = [...kept, `data: ${JSON.stringify(changed)}`].join('\n');
        return copy.join('\n\n');
      },
    };
  }
  return null;
}

/**
 * Rewrite the JSON-RPC result of the upstream's answer, or leave the answer
 * as it came: a batch, an error or bytes that are neither JSON nor an event
 * stream are returned untouched.
 */
function withResult(body: string, change: (result: Record<string, any>) => void): string {
  const found = locate(body);
  const result = record(found?.message?.result);
  if (!found || !result) return body;
  change(result);
  return found.put(found.message);
}

/** Complete the envelope before signing or storing. Never modify a replay. */
export function complete(body: string): string {
  return withResult(body, (result) => {
    result.resultType ??= 'complete';
  });
}

/**
 * A kept answer given again: the same bytes, under the id of the request that
 * asks now, with its statement marked `replayed`. Null if the body holds no
 * result to mark, which a kept answer always does.
 */
export function replay(body: string, id: unknown): string | null {
  const found = locate(body);
  const result = record(found?.message?.result);
  const statement = record(record(result?._meta)?.[PAID_CALLS]);
  if (!found || !statement) return null;
  statement.replayed = true;
  found.message.id = id ?? null;
  return found.put(found.message);
}

/** The lookup envelope stays outside the signed tool result, including for SSE upstreams. */
export function outcome(
  id: unknown,
  { key, exhausted, body }: { key: string; exhausted: boolean; body?: string },
): string {
  const savedResult = body ? record(locate(body)?.message?.result) : null;
  const receipt = savedResult?._meta?.[PAID_CALLS]?.receipt?.signature;
  const result =
    typeof receipt === 'string' && receipt
      ? { outcome: 'occurred', answer: 'available', replayed: true, receipt, savedResult }
      : { outcome: 'unknown' };
  return JSON.stringify({
    jsonrpc: '2.0',
    id: id ?? null,
    result: {
      resultType: 'complete',
      ...result,
      observation: {
        source: 'retained-paid-calls',
        window: { kind: 'current-record', operationKey: key },
        checkedAt: new Date().toISOString(),
        exhausted: exhausted && (!body || result.outcome === 'occurred'),
      },
    },
  });
}

/** `initialize` / `server/discover`: the server charges, and says so. */
export function advertise(
  body: string,
  negotiated: ReturnType<typeof capability>,
  lookup = false,
): string {
  return withResult(body, (result) => {
    const capabilities = record(result.capabilities) ?? (result.capabilities = {});
    const extensions = record(capabilities.extensions) ?? (capabilities.extensions = {});
    extensions[PAID_CALLS] = negotiated;
    if (lookup) extensions[CALL_OUTCOME] = {};
  });
}

/** `tools/list`: each tool carries what a call of it costs. */
export function priceTools(
  body: string,
  priceOf: (tool: string | null) => Amount | null,
  basis: Basis = 'fixed',
): string {
  return withResult(body, (result) => {
    if (!Array.isArray(result.tools)) return;
    for (const tool of result.tools) {
      const t = record(tool);
      if (!t) continue;
      const meta = record(t._meta) ?? (t._meta = {});
      const price = priceOf(typeof t.name === 'string' ? t.name : null);
      if (!price) {
        meta[PAID_CALLS] = { reason: 'unsupported_method' };
        continue;
      }
      meta[PAID_CALLS] = {
        price,
        basis,
        // The gateway cannot tell an operator's refusal from its answer: a
        // result is charged whether or not it says `isError`.
        chargesErrors: true,
      };
    }
  });
}

/** Which terms a call was charged under, on its statement. */
const under = (stated?: Stated) =>
  stated ? { termsId: stated.terms.termsId, termsHash: stated.termsHash } : {};

/** The charge statement on a result. */
export function statement(
  body: string,
  charge: { credits: number; chargeId: string | null; replayed: boolean; under?: Stated },
): string {
  return withResult(body, (result) => {
    const meta = record(result._meta) ?? (result._meta = {});
    meta[PAID_CALLS] = {
      charged: credits(charge.credits),
      ...(charge.chargeId ? { chargeId: charge.chargeId } : {}),
      method: 'prepaid',
      replayed: charge.replayed,
      ...under(charge.under),
    };
  });
}

/**
 * An unpaid or wrongly paid call of the `x402` method, in x402's own form for
 * MCP: a tool result with `isError`, the `PaymentRequired` object both as
 * structured content and as text. A client written for x402 alone reads it.
 */
export function x402Required(
  request: any,
  required: Record<string, unknown>,
  response?: Record<string, unknown>,
): string {
  const id = request.id;
  if (modernTool(request))
    return toolRefusal(id, required, response ? { 'x402/payment-response': response } : {});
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

/**
 * The hash of what a call answered: SHA-256 over the JCS text of the result,
 * without the two `_meta` members the gateway itself puts on it.
 */
export function resultHash(result: Record<string, any>): string {
  const { _meta, ...rest } = result;
  const kept = Object.entries(record(_meta) ?? {}).filter(
    ([k]) => k !== PAID_CALLS && k !== 'x402/payment-response',
  );
  return sha256(canonical(kept.length ? { ...rest, _meta: Object.fromEntries(kept) } : rest));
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
    under?: Stated;
    /** The payment's nonce is `boundNonce` of the terms named here and the call's key. */
    bound?: boolean;
    /**
     * Signs the receipt, given the hash of the result as the operator's server
     * gave it, or null when that result cannot be hashed ({@link hashable}).
     */
    receipt?: (resultHash: string | null) => { format: 'jws'; signature: string } | null;
    /** False when the server's answer is text no hash can name. Taken as true when absent. */
    attestable?: boolean;
  },
): string {
  return withResult(body, (result) => {
    // Before anything is added: the receipt names the answer, not the statement on it.
    const receipt =
      charge.receipt?.(charge.attestable === false ? null : resultHash(result)) ?? null;
    const meta = record(result._meta) ?? (result._meta = {});
    meta['x402/payment-response'] = receipt
      ? {
          ...charge.response,
          extensions: {
            ...record(charge.response.extensions),
            'offer-receipt': { info: { receipt } },
          },
        }
      : charge.response;
    meta[PAID_CALLS] = {
      charged: { amount: charge.amount, unit: charge.unit },
      ...(charge.chargeId ? { chargeId: charge.chargeId } : {}),
      method: 'x402',
      replayed: charge.replayed,
      ...under(charge.under),
      ...(charge.bound ? { binding: 'nonce' } : {}),
      ...(receipt ? { receipt } : {}),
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
  const result = record(locate(body)?.message?.result);
  const u = record(record(record(result?._meta)?.[PAID_CALLS])?.usage);
  if (!u || u.unit !== CREDIT_UNIT || typeof u.amount !== 'string') return price;
  if (!/^\d{1,9}$/.test(u.amount)) return price;
  return Math.min(parseInt(u.amount, 10), price);
}

/** A 200 that carries a JSON-RPC error is a call that did not happen: it is not charged. */
export function isJsonRpcError(body: string): boolean {
  return Boolean(record(locate(body)?.message)?.error);
}

/**
 * Did the upstream answer the call at all? A paid call is charged for an
 * answer the gateway can read: bytes it cannot find a JSON-RPC response in
 * are an upstream failure, not a result somebody owes for.
 */
export function hasResult(body: string): boolean {
  const result = record(locate(body)?.message?.result);
  // An intermediate exchange is not delivery. In particular an upstream
  // elicitation must release the hold before the client supplies more input.
  return !!result && (result.resultType === undefined || result.resultType === 'complete');
}

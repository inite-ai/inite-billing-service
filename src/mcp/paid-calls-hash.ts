/**
 * What `ai.inite/paid-calls` hashes: the canonical (RFC 8785) text of a value,
 * whether JSON text can be hashed at all, and the digests built on them (a
 * call, its terms, the nonce bound to terms, a result). These hashes are
 * signed and stored: the text they are taken over must not change by a byte.
 */
import { createHash } from 'node:crypto';
import { Amount, Basis, PAID_CALLS, record } from './paid-calls-protocol';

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

export const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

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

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
import {
  Amount,
  Basis,
  CALL_OUTCOME,
  CLIENT_CAPABILITIES,
  INVALID_PARAMS,
  PAID_CALLS,
  PAYMENT_REQUIRED,
  RefusalReason,
  X402Terms,
  capability,
  credits,
  modernTool,
  record,
  x402Only,
} from './paid-calls-protocol';
import { Stated, resultHash } from './paid-calls-hash';
import { error, locate, toolRefusal, withResult } from './paid-calls-body';

// The parts, under the path everything imports them from:
// - `paid-calls-protocol`  the names, the shapes and how a request is read
// - `paid-calls-hash`      canonical text and the digests taken over it
// - `paid-calls-body`      the JSON-RPC message inside an upstream's answer
// This file builds the answers: refusals, statements and what is advertised.
export {
  CALL_OUTCOME,
  GET_OUTCOME,
  PAID_CALLS,
  CREDIT_UNIT,
  PAYMENT_REQUIRED,
  MCP_VERSION,
  PROTOCOL_VERSION,
  CLIENT_CAPABILITIES,
  KEY_LIFETIME_SECONDS,
  credits,
  x402Only,
  capability,
  declared,
  authorization,
  modernTool,
} from './paid-calls-protocol';
export type { Basis, Amount, Authorization, RefusalReason, X402Terms } from './paid-calls-protocol';
export {
  canonical,
  hashable,
  callDigest,
  termsHash,
  boundNonce,
  termsOf,
  resultHash,
} from './paid-calls-hash';
export type { Terms, Stated } from './paid-calls-hash';
export { usedCredits, isJsonRpcError, hasResult } from './paid-calls-body';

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

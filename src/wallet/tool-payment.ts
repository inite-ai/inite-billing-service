import { X402_NETWORK, usdcAddress } from '../adapters/crypto/x402/protocol';
import { createHash } from 'node:crypto';
import { PAID_CALLS, canonical, termsHash } from '../mcp/paid-calls';
import { PaymentTerms, SellerResponse, X402ClientError, readTerms } from './x402-client';

/**
 * A payment for one MCP tool call, signed by the wallet and attached by the
 * agent.
 *
 * `pay` fetches a URL and pays what it asks: the wallet makes the request.
 * A tool call is not the wallet's to make. The agent's host holds the MCP
 * connection, its session and its credentials, and x402's MCP transport puts
 * the payment inside the call itself, in `_meta["x402/payment"]`. So here the
 * wallet does the part that is its own: it reads the terms the server gave,
 * holds them to the agent's limits, signs, and hands back what to attach.
 * The agent sends the call. Nothing of the agent's credentials passes
 * through billing.
 *
 * What the wallet cannot see it cannot confirm: whether the server ran the
 * call. The payment is recorded as signed and counts against the limits; it
 * is settled from the chain, like any authorization a seller might still use.
 */

/** x402's `payment-identifier`, which the `ai.inite/paid-calls` x402 profile uses as the call's key. */
const TOOL_KEY = /^[A-Za-z0-9_-]{16,128}$/;
export const validToolKey = (key: unknown): key is string =>
  typeof key === 'string' && TOOL_KEY.test(key);

/** USDC on Base as a CAIP-19 asset: the unit of the ceiling in the authorization. */
export const usdcUnit = () => `${X402_NETWORK}/erc20:${usdcAddress().toLowerCase()}`;

/**
 * The terms in what a server answered to an unpaid tool call. Either form:
 * x402's own (`PaymentRequired`, as a tool result's `structuredContent`), or
 * the x402 entry of a paid-calls refusal's `accepts`.
 */
export function toolTerms(given: unknown, allow: { upto?: boolean }): PaymentTerms {
  const g = given as any;
  const required =
    g && Array.isArray(g.accepts) && g.accepts.some((a: any) => a?.method === 'x402')
      ? {
          x402Version: 2,
          accepts: g.accepts
            .filter((a: any) => a?.method === 'x402')
            .map(({ method: _method, ...entry }: any) => entry),
        }
      : g;
  if (!required || typeof required !== 'object' || required.x402Version !== 2) {
    throw new X402ClientError('These are not x402 version 2 payment terms');
  }
  const asHttp: SellerResponse = {
    status: 402,
    headers: {
      'payment-required': Buffer.from(JSON.stringify(required)).toString('base64'),
    },
    body: '',
    truncated: false,
  };
  return readTerms(asHttp, allow);
}

/**
 * The terms the server states for paying this call by x402, when it states
 * them (`ai.inite/paid-calls`: an object and its hash, `termsHash`), checked
 * against what the wallet is about to sign. The hash goes back with the
 * payment, so the server runs the call under these terms or not at all.
 *
 * Stated terms that are not this call, or not this payment, are a server
 * saying one thing and asking for another: nothing is signed.
 */
export function statedTermsHash(
  given: unknown,
  call: { tool: string; arguments: unknown },
  signing: PaymentTerms,
): string | undefined {
  const g = given as any;
  const stated = Array.isArray(g?.terms)
    ? g.terms.find((t: any) => t?.method === 'x402')
    : g?.extensions?.[PAID_CALLS]?.info;
  if (!stated || typeof stated !== 'object') return undefined;
  const terms = stated.terms;
  const wrong = (what: string) =>
    new TermsMismatch(`The terms the server states do not match ${what}`);
  if (!terms || typeof terms !== 'object' || termsHash(terms) !== stated.termsHash) {
    throw wrong('their own hash');
  }
  const args = `sha256:${createHash('sha256')
    .update(canonical(call.arguments ?? {}), 'utf8')
    .digest('hex')}`;
  if (terms.tool !== call.tool || terms.argumentsHash !== args) throw wrong('this call');
  if (
    terms.amount !== signing.amount.toString() ||
    String(terms.payee).toLowerCase() !== signing.payTo.toLowerCase()
  ) {
    throw wrong('the payment it asks for');
  }
  return stated.termsHash;
}

export class TermsMismatch extends Error {}

/** What the call is, as the text the payment's nonce is bound to. */
export const toolCallText = (tool: string, args: unknown) =>
  canonical({ tool, arguments: args ?? {} });

/**
 * What the agent puts in the call's `_meta`: x402's payment, with the key as
 * its `payment-identifier`, and the paid-calls authorization beside it.
 */
export function toolMeta(input: {
  /** The payment header the wallet would send over HTTP: one name, base64 JSON. */
  header: Record<string, string>;
  key: string;
  max: bigint;
  termsHash?: string;
  /** The payment's nonce is paid-calls' `boundNonce` of those terms and the key. */
  bound?: boolean;
}): Record<string, unknown> {
  const encoded = Object.values(input.header)[0]!;
  const payment = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
  return {
    'x402/payment': {
      ...payment,
      extensions: {
        ...(payment.extensions ?? {}),
        'payment-identifier': { info: { required: true, id: input.key } },
      },
    },
    [PAID_CALLS]: {
      max: { amount: input.max.toString(), unit: usdcUnit() },
      idempotencyKey: input.key,
      method: 'x402',
      ...(input.termsHash ? { termsHash: input.termsHash } : {}),
      ...(input.termsHash && input.bound ? { binding: 'nonce' } : {}),
    },
  };
}

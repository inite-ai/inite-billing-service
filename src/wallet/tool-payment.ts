import { X402_NETWORK, usdcAddress } from '../adapters/crypto/x402/protocol';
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

/** Keys sorted, no whitespace: the same call always gives the same text. */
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
    'ai.inite/paid-calls': {
      max: { amount: input.max.toString(), unit: usdcUnit() },
      idempotencyKey: input.key,
      method: 'x402',
    },
  };
}

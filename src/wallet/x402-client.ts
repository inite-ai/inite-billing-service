import { lookup } from 'node:dns/promises';
import { lookup as lookupCallback } from 'node:dns';
import { Agent } from 'undici';
import { isIP } from 'node:net';
import { formatUnits, getAddress, isAddress } from 'viem';
import {
  Authorization,
  X402_HEADERS,
  X402_NETWORK,
  X402_NETWORK_V1,
  usdcAddress,
} from '../adapters/crypto/x402/protocol';
import { EIP2612_GAS_SPONSORING } from '../adapters/crypto/x402/upto';

/** The most of a seller's answer billing reads and hands back to the agent. */
const MAX_BODY_BYTES = 256 * 1024;
const FETCH_TIMEOUT_MS = 20_000;

export class X402ClientError extends Error {}

/** What a seller asks for, in a form billing pays: USDC on Base, exact or (when allowed) upto. */
export interface PaymentTerms {
  version: 1 | 2;
  /**
   * `exact`: this amount is paid. `upto`: this amount is the most that can
   * be taken, and the seller settles what the request did cost.
   */
  scheme: 'exact' | 'upto';
  /** `upto`: the one address the seller named as allowed to settle. */
  facilitator?: `0x${string}`;
  /** `upto`: the seller carries the payer's signed leave for Permit2 to the chain. */
  sponsored?: boolean;
  amount: bigint;
  payTo: `0x${string}`;
  maxTimeoutSeconds: number;
  description?: string;
  /** The seller's own entry, sent back as `accepted` (v2). */
  accepted: Record<string, unknown>;
}

export interface SellerResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
  truncated: boolean;
}

/** Private, loopback, link-local and other non-public addresses. */
export function isPublicAddress(ip: string): boolean {
  if (isIP(ip) === 4) {
    const [a, b] = ip.split('.').map(Number) as [number, number];
    return !(
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    );
  }
  const groups = ipv6Groups(ip);
  if (!groups) return false;
  // An IPv4 address carried inside an IPv6 one is judged as the IPv4 address
  // it reaches: mapped (::ffff:a.b.c.d, which a URL parser writes as
  // ::ffff:7f00:1), compatible (::a.b.c.d), NAT64 (64:ff9b::/96) and 6to4
  // (2002:a.b.c.d::/48). Without this ::ffff:7f00:1 read as public.
  const v4 = (hi: number, lo: number) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
  const head = groups.slice(0, 5).every((g) => g === 0);
  if (head && (groups[5] === 0xffff || groups[5] === 0)) {
    if (groups[5] === 0 && groups[6] === 0 && groups[7] <= 1) return false; // :: and ::1
    return isPublicAddress(v4(groups[6]!, groups[7]!));
  }
  if (groups[0] === 0x64 && groups[1] === 0xff9b && groups.slice(2, 6).every((g) => g === 0)) {
    return isPublicAddress(v4(groups[6]!, groups[7]!));
  }
  if (groups[0] === 0x2002) return isPublicAddress(v4(groups[1]!, groups[2]!));
  const first = groups[0]!;
  return !(
    (first & 0xfe00) === 0xfc00 || // fc00::/7, unique local
    (first & 0xffc0) === 0xfe80 || // fe80::/10, link local
    (first & 0xffc0) === 0xfec0 || // fec0::/10, site local
    (first & 0xff00) === 0xff00 // multicast
  );
}

/** The eight 16-bit groups of an IPv6 address, or null when it is not one. */
function ipv6Groups(ip: string): number[] | null {
  let text = ip.toLowerCase().split('%')[0]!;
  if (isIP(text) !== 6) return null;
  const quad = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (quad) {
    const [a, b, c, d] = quad.slice(1).map(Number) as [number, number, number, number];
    text = `${text.slice(0, quad.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [left, right] = text.split('::') as [string, string | undefined];
  const parse = (part: string) => (part ? part.split(':').map((g) => parseInt(g, 16)) : []);
  const l = parse(left);
  const r = right === undefined ? [] : parse(right);
  const groups =
    right === undefined ? l : [...l, ...new Array(8 - l.length - r.length).fill(0), ...r];
  return groups.length === 8 && groups.every((g) => g >= 0 && g <= 0xffff) ? groups : null;
}

/**
 * A URL billing may call for an agent: https, a public host that does not
 * resolve into our own network. Billing makes the request from its servers,
 * so an agent must not be able to point it at anything internal.
 */
export async function checkSellerUrl(raw: string): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new X402ClientError('Not a URL');
  }
  if (url.protocol !== 'https:') throw new X402ClientError('Only https URLs can be paid');
  if (url.username || url.password) throw new X402ClientError('URLs with credentials are refused');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const addresses = isIP(host)
    ? [host]
    : await lookup(host, { all: true, verbatim: true })
        .then((list) => list.map((a) => a.address))
        .catch(() => {
          throw new X402ClientError(`Cannot resolve ${host}`);
        });
  if (addresses.length === 0 || !addresses.every(isPublicAddress)) {
    throw new X402ClientError('This address is not on the public internet');
  }
  return url;
}

/**
 * Connections to sellers check the address they actually connect to, not
 * only the one checkSellerUrl saw: a host that answers DNS with a public
 * address first and a private one next (DNS rebinding) is refused at connect.
 */
const sellerAgent = new Agent({
  connect: {
    lookup: (hostname, options, callback) =>
      lookupCallback(hostname, { ...options, all: true }, (error, addresses) => {
        if (error) return callback(error, '', 0);
        const list = (addresses as unknown as { address: string; family: number }[]) ?? [];
        const safe = list.filter((a) => isPublicAddress(a.address));
        if (safe.length === 0 || safe.length !== list.length) {
          return callback(new X402ClientError('This address is not on the public internet'), '', 0);
        }
        if ((options as { all?: boolean }).all) return callback(null, safe as any, 0);
        return callback(null, safe[0]!.address, safe[0]!.family);
      }),
  },
});

/** One request to the seller: no redirects followed, a timeout, a size cap, public addresses only. */
export async function callSeller(
  url: URL,
  init: { method: string; headers: Record<string, string>; body?: string },
): Promise<SellerResponse> {
  const response = await fetch(url, {
    method: init.method,
    headers: init.headers,
    body: init.body,
    redirect: 'manual',
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    // @ts-expect-error Node's fetch takes an undici dispatcher; DOM typings don't know it
    dispatcher: sellerAgent,
  });
  const headers: Record<string, string> = {};
  response.headers.forEach((value, name) => (headers[name.toLowerCase()] = value));
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let truncated = false;
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY_BYTES) {
      truncated = true;
      await reader.cancel().catch(() => undefined);
      break;
    }
    chunks.push(value);
  }
  return {
    status: response.status,
    headers,
    body: Buffer.concat(chunks).toString('utf8'),
    truncated,
  };
}

function decodeBase64Json(value: string | undefined): any {
  if (!value) return null;
  try {
    return JSON.parse(Buffer.from(value, 'base64').toString('utf8'));
  } catch {
    return null;
  }
}

/**
 * The terms in a 402: v2 from `PAYMENT-REQUIRED`, v1 from the JSON body. Only
 * USDC on Base is taken, with the `exact` scheme, or with `upto` when the
 * caller allows it and the seller offers no exact price. Anything else is
 * reported, not paid.
 */
export function readTerms(response: SellerResponse, allow: { upto?: boolean } = {}): PaymentTerms {
  const v2 = decodeBase64Json(response.headers[X402_HEADERS.required.toLowerCase()]);
  let v1: any = null;
  if (!v2) {
    try {
      v1 = JSON.parse(response.body);
    } catch {
      v1 = null;
    }
  }
  const version: 1 | 2 = v2 ? 2 : 1;
  const accepts: any[] = (v2 ?? v1)?.accepts ?? [];
  if (!Array.isArray(accepts) || accepts.length === 0) {
    throw new X402ClientError('The site asked for payment but gave no x402 terms');
  }
  const usdc = usdcAddress().toLowerCase();
  const offered = (scheme: string) =>
    accepts.find(
      (a) =>
        a?.scheme === scheme &&
        (a?.network === X402_NETWORK || a?.network === X402_NETWORK_V1) &&
        String(a?.asset ?? '').toLowerCase() === usdc,
    );
  // An exact price is taken first: it is the one the payer can hold the seller to.
  const exact = offered('exact');
  const upto = !exact && v2 && allow.upto ? offered('upto') : undefined;
  const entry = exact ?? upto;
  if (!entry && v2 && offered('upto')) {
    throw new X402ClientError(
      'The site prices this request as a maximum (x402 "upto"), which this wallet does not pay',
    );
  }
  if (!entry) {
    throw new X402ClientError(
      'The site does not take USDC on Base, which is what the wallet holds',
    );
  }
  const amount = String(entry.amount ?? entry.maxAmountRequired ?? '');
  if (!/^\d{1,30}$/.test(amount) || BigInt(amount) === 0n) {
    throw new X402ClientError('The site asked for no valid amount');
  }
  if (!isAddress(String(entry.payTo ?? ''), { strict: false })) {
    throw new X402ClientError('The site named no valid recipient');
  }
  const timeout = Number(entry.maxTimeoutSeconds);
  let settles: { facilitator: `0x${string}`; sponsored: boolean } | null = null;
  if (upto) {
    const facilitator = String(entry.extra?.facilitatorAddress ?? '');
    if (!isAddress(facilitator, { strict: false })) {
      throw new X402ClientError('The site did not say who settles its "upto" payment');
    }
    const named = entry.extra?.gasSponsoring;
    settles = {
      facilitator: getAddress(facilitator),
      sponsored:
        Boolean(v2?.extensions?.[EIP2612_GAS_SPONSORING]) ||
        (Array.isArray(named) && named.includes(EIP2612_GAS_SPONSORING)),
    };
  }
  return {
    version,
    scheme: settles ? 'upto' : 'exact',
    ...(settles ?? {}),
    amount: BigInt(amount),
    payTo: getAddress(entry.payTo),
    maxTimeoutSeconds: Number.isFinite(timeout) && timeout > 0 ? Math.min(timeout, 3600) : 300,
    description: entry.description ?? v2?.resource?.description,
    accepted: entry,
  };
}

/** The payment header to repeat the request with. */
export function paymentHeader(
  terms: PaymentTerms,
  authorization: Authorization,
  signature: `0x${string}`,
): Record<string, string> {
  const payload = {
    signature,
    authorization: {
      from: authorization.from,
      to: authorization.to,
      value: authorization.value.toString(),
      validAfter: authorization.validAfter.toString(),
      validBefore: authorization.validBefore.toString(),
      nonce: authorization.nonce,
    },
  };
  const body =
    terms.version === 2
      ? { x402Version: 2, accepted: terms.accepted, payload }
      : { x402Version: 1, scheme: 'exact', network: X402_NETWORK_V1, payload };
  const value = Buffer.from(JSON.stringify(body)).toString('base64');
  return terms.version === 2
    ? { [X402_HEADERS.signature]: value }
    : { [X402_HEADERS.v1Payment]: value };
}

/** The seller's settlement answer, if it sent one: its transaction hash. */
/**
 * What the seller says it settled of a payment signed as a maximum, in USDC,
 * or null when it does not say or says more than was signed. The seller's
 * word, not the chain's: the transaction beside it is what proves it.
 */
export function settledAmount(response: SellerResponse, max: bigint): string | null {
  const settled = decodeBase64Json(response.headers[X402_HEADERS.response.toLowerCase()]);
  const amount = settled?.amount;
  if (typeof amount !== 'string' || !/^\d{1,78}$/.test(amount)) return null;
  if (BigInt(amount) > max) return null;
  return formatUnits(BigInt(amount), 6);
}

export function settledTransaction(response: SellerResponse): string | null {
  const settled =
    decodeBase64Json(response.headers[X402_HEADERS.response.toLowerCase()]) ??
    decodeBase64Json(response.headers[X402_HEADERS.v1Response.toLowerCase()]);
  const tx = settled?.transaction;
  return typeof tx === 'string' && /^0x[0-9a-fA-F]{64}$/.test(tx) ? tx : null;
}

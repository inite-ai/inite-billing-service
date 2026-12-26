import type { X402Payment } from '@prisma/client';
import { DecodedPayment, X402_NETWORK, usdcAddress } from '../adapters/crypto/x402/protocol';
import { Relayer } from '../adapters/crypto/x402/relayer';
import { UptoPayment, uptoNonce } from '../adapters/crypto/x402/upto';
import { canonical, sha256 } from './paid-calls-hash';

/**
 * What a tool call paid by x402 is made of, without a database or a chain:
 * the names and time limits of the transport, the offer a call is paid
 * under, what makes a payment single-use, the outcomes of taking and of
 * settling one, and the fingerprint that tells one call from another.
 * The order of operations is mcp-x402-calls.ts.
 */

// The same canonical text as paid-calls: one function, so the two cannot drift.
export { canonical };

export const X402_PAYMENT = 'x402/payment';
export const X402_PAYMENT_RESPONSE = 'x402/payment-response';
export const PAYMENT_IDENTIFIER = 'payment-identifier';

/**
 * How long a payment has to stay valid: the call (30 s at most), the wait for
 * the transaction (20 s), and room for clocks. Short on purpose: until it
 * expires, a signed authorization nobody settled is still out there.
 */
export const CALL_TIMEOUT_SECONDS = 120;

/** What must be left of a payment's validity when its call starts: the call, the queue, the block. */
export const MIN_CALL_VALIDITY_SECONDS = 60;

/** USDC on Base as a CAIP-19 asset: the unit of an x402 ceiling. */
export function usdcUnit(): string {
  return `${X402_NETWORK}/erc20:${usdcAddress().toLowerCase()}`;
}

/** x402's payment-identifier: 16 to 128 of letters, digits, hyphens, underscores. */
export const validCallKey = (key: string) => /^[A-Za-z0-9_-]{16,128}$/.test(key);

export interface Offer {
  payTo: `0x${string}`;
  /** USDC smallest units for one credit. */
  perCredit: bigint;
  relayer: Relayer;
  /**
   * `exact` for a server whose prices are exact. `upto` for one whose prices
   * are ceilings: the payer signs the ceiling and what the call used is settled.
   */
  scheme: 'exact' | 'upto';
}

/** A checked payment of either scheme. */
export type Paid =
  { scheme: 'exact'; payment: DecodedPayment } | { scheme: 'upto'; payment: UptoPayment };

/** What makes an authorization single-use, whatever its scheme. */
export interface Identity {
  payer: string;
  nonce: string;
  valueRaw: string;
  validBefore: bigint;
}

export function identity(paid: Paid): Identity {
  if (paid.scheme === 'upto') {
    const p = paid.payment;
    return {
      payer: p.from.toLowerCase(),
      nonce: uptoNonce(p),
      valueRaw: p.max.toString(),
      validBefore: p.deadline,
    };
  }
  const a = paid.payment.authorization;
  return {
    payer: a.from.toLowerCase(),
    nonce: a.nonce,
    valueRaw: a.value.toString(),
    validBefore: a.validBefore,
  };
}

export type Begun =
  /** The payment does not pay this call: answer with the terms and why. */
  | { kind: 'required'; error: string; reason: string }
  /** The request itself is wrong: the key, or what it is bound to. */
  | { kind: 'invalid'; detail: string }
  /** This key already paid for this very call. It does not open the call again. */
  | { kind: 'used'; row: X402Payment }
  | {
      kind: 'claimed';
      paid: Paid;
      payer: string;
      row: X402Payment;
      /** The transaction that already spent this payment, sent by somebody else. */
      landed?: `0x${string}`;
    };

export type Settled =
  | { ok: true; transaction: string; confirmed: boolean }
  | { ok: false; reason: string; transaction?: string };

/**
 * What a paid call is, in one digest: the same key with another tool, other
 * arguments or other terms is another call, and is refused.
 */
export function callFingerprint(call: {
  server: string;
  tool: string;
  arguments: unknown;
  payTo: string;
  asset: string;
  max: string;
  operationKey: string;
}): string {
  return sha256(
    canonical({
      server: call.server,
      tool: call.tool,
      arguments: `sha256:${sha256(canonical(call.arguments ?? {}))}`,
      payTo: call.payTo.toLowerCase(),
      asset: call.asset,
      max: call.max,
      operationKey: call.operationKey,
    }),
  );
}

/** `extensions["payment-identifier"].info.id` of a PaymentPayload, when it is there. */
export function identifier(raw: unknown): string | undefined {
  const info = (raw as any)?.extensions?.[PAYMENT_IDENTIFIER]?.info;
  return typeof info?.id === 'string' ? info.id : undefined;
}

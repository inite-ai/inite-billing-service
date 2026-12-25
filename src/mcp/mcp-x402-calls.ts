import { createHash } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { X402Payment } from '@prisma/client';
import { getAddress } from 'viem';
import { PrismaService } from '../common/services/prisma.service';
import { loadCryptoSettings } from '../adapters/crypto/crypto-config';
import {
  DecodedPayment,
  USDC_DOMAIN,
  X402Error,
  X402_NETWORK,
  checkAuthorization,
  parsePayment,
  settlementResponse,
  usdcAddress,
} from '../adapters/crypto/x402/protocol';
import { Relayer } from '../adapters/crypto/x402/relayer';
import {
  EIP2612_GAS_SPONSORING,
  UptoPayment,
  checkUpto,
  isUpto,
  parseUptoPayment,
  sponsoringOffer,
  uptoNonce,
} from '../adapters/crypto/x402/upto';
import { Settlements } from '../adapters/crypto/x402/settlements';
import { gatewayResource } from './mcp-gateway-resource';

/**
 * One tool call of a proxied MCP server, paid directly by x402: the `x402`
 * method of `ai.inite/paid-calls`, on x402's own MCP transport
 * (specs/transports-v2/mcp.md in the x402 repository).
 *
 * WHY a separate address. The crypto rail matches a transfer into a receiving
 * wallet to an open invoice by its exact amount. A tool call paid into that
 * wallet could settle somebody's order. So these payments go to an address
 * the rail does not watch (`x402.callsAddress`), and what they paid for is
 * recorded here, on the claim: which server, which call.
 *
 * The order is verify, claim, run, settle. The payment is checked and claimed
 * before the operator's server is called, so one authorization cannot pay for
 * two calls; it is put on chain only after the server answered, so a call
 * that failed costs nothing. Nothing here touches the credit ledger.
 */

export const X402_PAYMENT = 'x402/payment';
export const X402_PAYMENT_RESPONSE = 'x402/payment-response';
const PAYMENT_IDENTIFIER = 'payment-identifier';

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
interface Identity {
  payer: string;
  nonce: string;
  valueRaw: string;
  validBefore: bigint;
}

function identity(paid: Paid): Identity {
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

/** RFC 8785 for the values JSON-RPC carries: keys sorted, no whitespace. */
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

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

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

@Injectable()
export class McpX402Calls {
  private readonly logger = new Logger(McpX402Calls.name);
  private readonly settlements: Settlements;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {
    this.settlements = new Settlements(prisma);
  }

  /**
   * Whether a call of this server can be paid by x402 now: the operator of
   * billing switched it on, the server names what a credit costs in USDC,
   * there is an address for these payments and a relayer to settle them.
   */
  async offer(server: {
    x402CreditPrice?: string | null;
    featureCode?: string | null;
    usagePriced?: boolean | null;
  }): Promise<Offer | null> {
    if (this.config.get('MCP_X402_CALLS_ENABLED') !== 'true') return null;
    const price = server.x402CreditPrice;
    if (!price || !/^[1-9]\d{0,19}$/.test(price) || server.featureCode) return null;
    // A ceiling can only be paid with a scheme that settles less than was
    // signed. That one needs its own relayer policy, so its own switch.
    const scheme = server.usagePriced ? 'upto' : 'exact';
    if (scheme === 'upto' && this.config.get('MCP_X402_UPTO_ENABLED') !== 'true') return null;
    const settings = await loadCryptoSettings(this.prisma);
    if (!settings?.isActive || !settings.x402.callsAddress) return null;
    const relayer = await this.settlements.relayer();
    if (!relayer) return null;
    return {
      payTo: getAddress(settings.x402.callsAddress),
      perCredit: BigInt(price),
      relayer,
      scheme,
    };
  }

  /** The one way this gateway is paid by x402: this much USDC on Base, to this address. */
  accepts(offer: Offer, amount: bigint) {
    return {
      scheme: offer.scheme,
      network: X402_NETWORK,
      amount: amount.toString(),
      asset: usdcAddress(),
      payTo: offer.payTo,
      maxTimeoutSeconds: CALL_TIMEOUT_SECONDS,
      extra:
        offer.scheme === 'upto'
          ? // The one address that may settle, which the payer signs into the witness.
            {
              ...USDC_DOMAIN,
              assetTransferMethod: 'permit2',
              facilitatorAddress: offer.relayer.address,
              // Said here too, for a client that reads the terms out of a
              // paid-calls refusal, which carries no x402 extensions.
              gasSponsoring: [EIP2612_GAS_SPONSORING],
            }
          : { ...USDC_DOMAIN },
    };
  }

  /** x402's `PaymentRequired` for a tool call. */
  required(offer: Offer, amount: bigint, tool: string, error?: string) {
    return {
      x402Version: 2,
      error: error ?? 'Payment required',
      resource: {
        url: `mcp://tool/${tool}`,
        description: `One call of ${tool}`,
        mimeType: 'application/json',
      },
      accepts: [this.accepts(offer, amount)],
      extensions: {
        // A payer without Permit2's leave on chain, and without ETH to give
        // it, sends the leave signed; the relayer carries both.
        ...(offer.scheme === 'upto' ? { [EIP2612_GAS_SPONSORING]: sponsoringOffer() } : {}),
        [PAYMENT_IDENTIFIER]: {
          info: { required: true },
          schema: {
            $schema: 'https://json-schema.org/draft/2020-12/schema',
            type: 'object',
            properties: {
              required: { type: 'boolean' },
              id: { type: 'string', minLength: 16, maxLength: 128 },
            },
            required: ['required'],
          },
        },
      },
    };
  }

  /**
   * Check the payment a call carries and take it for this call. Nothing is
   * sent to the chain here.
   */
  async begin(input: {
    server: { id: string; slug: string };
    userId: string;
    tool: string;
    args: unknown;
    key: string;
    max: string;
    raw: unknown;
    offer: Offer;
    amount: bigint;
    /** The nonce the caller says its payment has: the one that binds it to the terms it names. */
    bound?: string;
    /** The nonce a payment bound to this call's terms and key would have, said or not. */
    binds?: string;
    now?: Date;
  }): Promise<Begun> {
    const now = input.now ?? new Date();
    let paid: Paid;
    try {
      if (isUpto(input.raw) !== (input.offer.scheme === 'upto')) {
        throw new X402Error(
          'unsupported_scheme',
          `This call is paid with the "${input.offer.scheme}" scheme`,
        );
      }
      if (input.offer.scheme === 'upto') {
        paid = { scheme: 'upto', payment: parseUptoPayment(input.raw) };
      } else {
        const payment = parsePayment(input.raw);
        if (payment.version !== 2) {
          throw new X402Error('invalid_x402_version', 'A tool call is paid with x402 version 2');
        }
        paid = { scheme: 'exact', payment };
      }
    } catch (error) {
      if (error instanceof X402Error) {
        return { kind: 'required', error: error.message, reason: error.reason };
      }
      throw error;
    }
    const who = identity(paid);

    // One key, not two: x402's own identifier, when the payment carries it,
    // is the call's operationKey.
    const id = identifier(input.raw);
    if (id !== undefined && id !== input.key) {
      return { kind: 'invalid', detail: 'the payment-identifier id is not the operationKey' };
    }

    const fingerprint = callFingerprint({
      server: gatewayResource(this.config, input.server.slug),
      tool: input.tool,
      arguments: input.args,
      payTo: input.offer.payTo,
      asset: usdcUnit(),
      max: input.max,
      operationKey: input.key,
    });
    // A caller's keys are their own: the same key from two callers is two calls.
    const callKey = `${input.userId}:${input.key}`;

    // Asked before the payment is held against today's price: a call that was
    // paid for stays paid for when the price changes afterwards.
    const earlier = await this.settlements.findCall(input.server.id, callKey);
    if (earlier) return this.again(earlier, who, fingerprint);

    // The caller said its payment is bound to the terms it named. One that is
    // not was signed for something else, or for nothing in particular.
    if (input.bound && who.nonce.toLowerCase() !== input.bound.toLowerCase()) {
      return {
        kind: 'invalid',
        detail: 'the nonce of the payment is not the one that binds it to these terms and this key',
      };
    }

    // An `exact` authorization is settled by whoever broadcasts it, and it
    // is public once any transaction carried it. If this one is on chain
    // already and nothing here has claimed it, the payer has paid the payee
    // for this call and is owed it: its window and the relayer's fees no
    // longer matter. Only for a payment bound to this call: the nonce then
    // holds the caller's key, which no transaction shows, so reading the
    // chain is not enough to present somebody else's payment.
    const landed = await this.landedFor(input, paid, who);

    try {
      // For a payment already on chain there is nothing left to check: the
      // token took the signature and moved the money as it was signed.
      if (landed) {
        // falls through to the claim
      } else if (paid.scheme === 'upto') {
        checkUpto(
          paid.payment,
          {
            payTo: input.offer.payTo,
            facilitator: input.offer.relayer.address,
            max: input.amount,
          },
          now,
        );
      } else {
        checkAuthorization(
          paid.payment,
          {
            amountRaw: input.amount.toString(),
            receiverAddress: input.offer.payTo,
            // The terms do not expire; the payment's own window is checked.
            expiresAt: new Date(now.getTime() + CALL_TIMEOUT_SECONDS * 1000),
          },
          now,
        );
      }
    } catch (error) {
      if (error instanceof X402Error) {
        return { kind: 'required', error: error.message, reason: error.reason };
      }
      throw error;
    }

    // The payment has to outlive the call it pays for and the wait for its
    // transaction; one signed to lapse sooner would buy the work and then
    // fail to settle.
    if (
      !landed &&
      who.validBefore < BigInt(Math.floor(now.getTime() / 1000) + MIN_CALL_VALIDITY_SECONDS)
    ) {
      return {
        kind: 'required',
        error: `The payment must stay valid for at least ${MIN_CALL_VALIDITY_SECONDS} seconds`,
        reason: 'expired',
      };
    }

    try {
      // Whether the relayer can settle at all is asked before the work, not
      // after it: with fees too high or today's budget spent, the call would
      // run and its answer be withheld.
      // Not for a payment already on chain: nothing will be sent for it.
      if (!landed) {
        await this.settlements.assertCanSettle(input.offer.relayer);
        if (paid.scheme === 'upto') await input.offer.relayer.verifyUpto(paid.payment);
        else await input.offer.relayer.verifyBeforeWork(paid.payment);
      }
    } catch (error) {
      if (error instanceof X402Error) {
        return { kind: 'required', error: error.message, reason: error.reason };
      }
      throw error;
    }

    let claim;
    try {
      claim = await this.settlements.claimAuthorization(who, {
        mcpServerId: input.server.id,
        callKey,
        fingerprint,
      });
    } catch (error: any) {
      this.logger.error(
        `Could not claim an x402 payment for ${input.server.slug}: ${error?.message}`,
      );
      throw error;
    }
    if (!claim.claimed) {
      // Lost a race with the same key, or the authorization is already taken
      // for something else: an order, another call.
      const same = await this.settlements.findCall(input.server.id, callKey);
      if (same) return this.again(same, who, fingerprint);
      return { kind: 'invalid', detail: 'this payment is already taken for something else' };
    }
    return {
      kind: 'claimed',
      paid,
      payer: getAddress(who.payer),
      row: claim.row,
      ...(landed ? { landed } : {}),
    };
  }

  /**
   * The transaction that already spent the payment of this call, when
   * somebody other than this gateway sent it. Null for anything else.
   */
  private async landedFor(
    input: { offer: Offer; amount: bigint; binds?: string },
    paid: Paid,
    who: Identity,
  ): Promise<`0x${string}` | null> {
    if (paid.scheme !== 'exact' || !input.binds) return null;
    if (who.nonce.toLowerCase() !== input.binds.toLowerCase()) return null;
    const a = paid.payment.authorization;
    if (getAddress(a.to) !== getAddress(input.offer.payTo) || a.value !== input.amount) return null;
    const relayer = input.offer.relayer;
    try {
      if (!(await relayer.used(paid.payment))) return null;
    } catch {
      return null;
    }
    if (!(await relayer.signed(paid.payment))) return null;
    return relayer.landed(paid.payment);
  }

  /** A lookup has no payment proof. Only a confirmed settlement permits a read. */
  async settledDigest(serverId: string, userId: string, key: string): Promise<string | null> {
    const row = await this.settlements.findCall(serverId, `${userId}:${key}`);
    return row?.status === 'mined' ? row.fingerprint : null;
  }

  /** Whether this caller has already sent a call under this key to this server. */
  async seen(serverId: string, userId: string, key: string): Promise<boolean> {
    return (await this.settlements.findCall(serverId, `${userId}:${key}`)) !== null;
  }

  /** The key was seen before: the same call again, or a misuse of the key. */
  private again(earlier: X402Payment, who: Identity, fingerprint: string): Begun {
    if (earlier.fingerprint !== fingerprint) {
      return { kind: 'invalid', detail: 'this operationKey was used for another call' };
    }
    if (earlier.payer !== who.payer || earlier.nonce !== who.nonce) {
      return { kind: 'invalid', detail: 'this operationKey was used with another payment' };
    }
    // `sending`: the call happened and its payment is on its way to the chain.
    if (earlier.status === 'claimed' || earlier.status === 'sending') {
      return { kind: 'invalid', detail: 'a call with this operationKey is still in progress' };
    }
    if (earlier.status === 'failed' || earlier.status === 'reverted') {
      return {
        kind: 'invalid',
        detail: 'the payment for this operationKey failed; use a new key',
      };
    }
    return { kind: 'used', row: earlier };
  }

  /** The call did not happen: the payment stays the payer's. */
  release(row: X402Payment): Promise<void> {
    return this.settlements.release(row.id);
  }

  /**
   * The call happened: put its payment on chain, for `amount`. An `exact`
   * payment moves what was signed whatever `amount` says; an `upto` one moves
   * `amount`, and nothing at all when the call used nothing.
   */
  async settle(
    offer: Offer,
    paid: Paid,
    row: X402Payment,
    amount: bigint,
    landed?: `0x${string}`,
  ): Promise<Settled> {
    if (landed) {
      await this.settlements.settledByAnother(row, landed);
      return { ok: true, transaction: landed, confirmed: true };
    }
    let hash: `0x${string}`;
    try {
      if (paid.scheme === 'upto') {
        if (amount === 0n) {
          await this.settlements.settleNothing(row.id);
          return { ok: true, transaction: '', confirmed: true };
        }
        const payment = paid.payment;
        hash = await this.settlements.submitWith(row.id, amount, (spent) =>
          offer.relayer.sendUpto(payment, amount, spent),
        );
      } else {
        hash = await this.settlements.submit(offer.relayer, paid.payment, row.id);
      }
    } catch (error: any) {
      const other = await this.byAnother(offer, paid, row);
      if (other) return other;
      if (error instanceof X402Error) return { ok: false, reason: error.reason };
      this.logger.error(`x402 settlement of call ${row.callKey} failed: ${error?.message}`);
      return { ok: false, reason: 'unexpected_settle_error' };
    }
    const mined = await this.settlements.confirm(offer.relayer, hash, row.id);
    if (mined === false) {
      return (
        (await this.byAnother(offer, paid, row)) ?? {
          ok: false,
          reason: 'settlement_reverted',
          transaction: hash,
        }
      );
    }
    return { ok: true, transaction: hash, confirmed: mined === true };
  }

  /**
   * Our settlement was refused or reverted. If that is because somebody else
   * put the same authorization on chain while the tool ran, the call is paid:
   * the payer's money reached the payee, and withholding the answer would
   * take it for nothing. This claim was ours before the work, so it needs no
   * binding to be honoured.
   */
  private async byAnother(offer: Offer, paid: Paid, row: X402Payment): Promise<Settled | null> {
    if (paid.scheme !== 'exact') return null;
    const hash = await offer.relayer.landed(paid.payment);
    if (!hash) return null;
    await this.settlements.settledByAnother(row, hash);
    this.logger.warn(`x402 payment of call ${row.callKey} was settled by another sender: ${hash}`);
    return { ok: true, transaction: hash, confirmed: true };
  }

  /** x402's `SettlementResponse`, for `result._meta["x402/payment-response"]`. */
  response(input: {
    success: boolean;
    payer: string;
    amount: string;
    transaction?: string | null;
    errorReason?: string;
  }) {
    return settlementResponse({ ...input, version: 2 });
  }
}

/** `extensions["payment-identifier"].info.id` of a PaymentPayload, when it is there. */
function identifier(raw: unknown): string | undefined {
  const info = (raw as any)?.extensions?.[PAYMENT_IDENTIFIER]?.info;
  return typeof info?.id === 'string' ? info.id : undefined;
}

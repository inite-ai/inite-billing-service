import {
  HttpStatus,
  BadRequestException,
  ConflictException,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { Wallet, WalletPayment } from '@prisma/client';
import { formatUnits, parseUnits } from 'viem';
import { PrismaService } from '../common/services/prisma.service';
import { loadCryptoSettings } from '../adapters/crypto/crypto-config';
import { baseClient } from '../adapters/crypto/x402/relayer';
import {
  Authorization,
  X402_CHAIN,
  typedDataPayload,
  usdcAddress,
} from '../adapters/crypto/x402/protocol';
import { OPERATION_CONFLICT, boundNonce, operationHash, validKey } from './payment-binding';
import { assertPayee } from './payment-refusal';
import { SelfAgentError, checkKeyStamp } from './self-agent';
import { BLOCKED_HEADERS, answer } from './seller-call';
import { SIGN_RAW_PAYLOAD_PATH, joinSignature, signRawPayloadRequest } from './turnkey-sign';
import { TurnkeyRequestError, TurnkeyWallets } from './turnkey-wallets';
import {
  UptoPlan,
  loadPlan,
  planUpto,
  storePlan,
  uptoHeader,
  uptoPayloads,
  walletUptoEnabled,
} from './upto-pay';
import {
  PaymentTerms,
  X402ClientError,
  callSeller,
  checkSellerUrl,
  paymentHeader,
  readTerms,
  settledTransaction,
} from './x402-client';

/** How long a prepared payment waits for the agent's stamp. */
const STAMP_WINDOW_SECONDS = 10 * 60;

export interface SelfAgentPayInput {
  url: string;
  maxAmount: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  /** Repeating the call with the same key and the same request does not pay again. */
  operationKey: string;
  /** The DID of the agent being paid: its published addresses must include the one asked for. */
  payeeDid?: string;
}

/** What the wallet service lends: the agent's wallet and its balance. */
export interface SelfAgentWalletAccess {
  require(did: string): Promise<Wallet>;
  balance(address: `0x${string}`): Promise<bigint>;
}

/**
 * An agent's own wallet paying a seller, in its two steps: the payment
 * prepared from the seller's x402 terms for the owner key's stamp, and the
 * stamped payment signed in Turnkey and carried to the seller.
 */
export class SelfAgentPayments {
  constructor(
    private readonly prisma: PrismaService,
    private readonly turnkey: TurnkeyWallets,
    private readonly logger: Logger,
    private readonly own: SelfAgentWalletAccess,
  ) {}

  /**
   * Ask the seller, read its x402 terms, and prepare the payment for the
   * agent's stamp. A seller that does not ask for payment is answered as is.
   */
  async prepare(did: string, input: SelfAgentPayInput) {
    const wallet = await this.own.require(did);
    let max: bigint;
    try {
      max = parseUnits(String(input.maxAmount ?? ''), 6);
    } catch {
      throw new BadRequestException('maxAmount is a USDC amount, e.g. "2.50"');
    }
    if (!validKey(input.operationKey)) {
      throw new BadRequestException('operationKey is 16 to 128 characters, no spaces');
    }
    const url = await checkSellerUrl(input.url).catch((e: Error) => {
      throw new BadRequestException(e.message);
    });
    const call = {
      method: (input.method ?? 'GET').toUpperCase(),
      headers: Object.fromEntries(
        Object.entries(input.headers ?? {}).filter(([name]) => !BLOCKED_HEADERS.test(name)),
      ),
      ...(input.body !== undefined ? { body: input.body } : {}),
    };
    const first = await callSeller(url, call).catch((e: Error) => {
      throw new BadRequestException(`The site did not answer: ${e.message}`);
    });
    if (first.status !== 402) return { payment: null, response: answer(first) };

    let terms: PaymentTerms;
    try {
      terms = readTerms(first, { upto: walletUptoEnabled() });
    } catch (e) {
      if (e instanceof X402ClientError) throw new BadRequestException(e.message);
      throw e;
    }
    const amount = formatUnits(terms.amount, 6);
    await assertPayee(input.payeeDid, terms.payTo, (_reason, message) => {
      throw new BadRequestException(message);
    });
    if (terms.amount > max) {
      throw new BadRequestException(`The site asks ${amount} USDC, more than maxAmount`);
    }
    const balance = await this.own.balance(wallet.address as `0x${string}`);
    if (balance < terms.amount) {
      throw new BadRequestException(
        `The wallet holds ${formatUnits(balance, 6)} USDC; the site asks ${amount}. Fund ${wallet.address} (USDC on Base).`,
      );
    }

    const now = Math.floor(Date.now() / 1000);
    const authorization: Authorization = {
      from: wallet.address as `0x${string}`,
      to: terms.payTo,
      value: terms.amount,
      validAfter: BigInt(now - 60),
      validBefore: BigInt(now + Math.min(terms.maxTimeoutSeconds, STAMP_WINDOW_SECONDS)),
      nonce: boundNonce({
        payer: wallet.id,
        from: wallet.address,
        method: call.method,
        url: url.toString(),
        body: input.body,
        asset: usdcAddress(),
        payTo: terms.payTo,
        value: terms.amount,
        key: input.operationKey,
        ...(terms.scheme === 'upto' ? { scheme: 'upto' as const } : {}),
      }),
    };
    // Under an operation key the nonce is the request's own, so a repeat
    // finds the first payment. One already paid is returned as it is; USDC
    // would settle that nonce only once anyway.
    const keyHash = operationHash(wallet.id, input.operationKey);
    const earlier = await this.prisma.walletPayment.findFirst({
      where: {
        OR: [{ walletId: wallet.id, nonce: authorization.nonce }, { operationHash: keyHash }],
      },
    });
    // The key's payment is on other terms: the seller named another amount
    // or payee, or the request is another one. One key is one payment.
    if (earlier && earlier.nonce !== authorization.nonce) throw keyConflict();
    if (earlier && ['paid', 'signing'].includes(earlier.status)) {
      return { payment: { ...describePayment(earlier), replayed: true } };
    }
    const signRequest = (payload: string) =>
      signRawPayloadRequest({
        organizationId: wallet.subOrganizationId,
        signWith: wallet.address,
        payload,
      });
    // A price that is a maximum is signed as a Permit2 transfer the seller
    // settles for what the request cost; and, when the chain has no leave
    // for Permit2 yet, as that leave too, which is a second thing to stamp.
    let plan: UptoPlan | null = null;
    if (terms.scheme === 'upto') {
      const settings = await loadCryptoSettings(this.prisma);
      try {
        plan = await planUpto(baseClient(settings?.rpcUrls[X402_CHAIN]), {
          from: wallet.address as `0x${string}`,
          terms,
          nonce: authorization.nonce,
          validAfter: authorization.validAfter,
          deadline: authorization.validBefore,
        });
      } catch (e) {
        if (e instanceof X402ClientError) throw new BadRequestException(e.message);
        throw e;
      }
    }
    const payloads = plan ? uptoPayloads(plan) : null;
    const request = signRequest(payloads ? payloads.payment : typedDataPayload(authorization));
    const permitRequest = payloads?.permit ? signRequest(payloads.permit) : null;
    // One payment waits for the stamp at a time.
    await this.prisma.walletPayment.updateMany({
      where: { walletId: wallet.id, status: 'prepared' },
      data: { status: 'expired' },
    });
    const data = {
      walletId: wallet.id,
      url: url.toString().slice(0, 2000),
      call,
      terms: {
        version: terms.version,
        accepted: terms.accepted,
        maxTimeoutSeconds: terms.maxTimeoutSeconds,
        ...(plan ? { upto: storePlan(plan), ...(permitRequest ? { permitRequest } : {}) } : {}),
      } as any,
      payTo: terms.payTo,
      valueRaw: terms.amount.toString(),
      nonce: authorization.nonce,
      operationHash: keyHash,
      validAfter: new Date(Number(authorization.validAfter) * 1000),
      validBefore: new Date(Number(authorization.validBefore) * 1000),
      request,
    };
    // A payment under the same key that was never made is prepared again in its own row.
    const payment = earlier
      ? await this.prisma.walletPayment.update({
          where: { id: earlier.id },
          data: { ...data, status: 'prepared', httpStatus: null, txHash: null, error: null },
        })
      : await this.prisma.walletPayment.create({ data }).catch((error: any) => {
          // Two requests under one key at once: the index let one of them in.
          if (error?.code === 'P2002') throw keyConflict();
          throw error;
        });
    return {
      payment: {
        ...describePayment(payment),
        description: terms.description ?? null,
        /** Stamp exactly this string with your key (Turnkey ApiKeyStamper), then confirm. */
        request,
        ...(plan
          ? {
              scheme: 'upto',
              note: 'The amount is the most this request can cost; the site settles what it did cost.',
            }
          : {}),
        ...(permitRequest
          ? {
              /** The wallet's leave for Permit2 to move this payment, not on chain yet: stamp it too. */
              permitRequest,
              confirm: `POST /v1/agent-wallet/payments/${payment.id}/confirm { "stamp": "<X-Stamp of request>", "permitStamp": "<X-Stamp of permitRequest>" }`,
            }
          : {
              confirm: `POST /v1/agent-wallet/payments/${payment.id}/confirm { "stamp": "<X-Stamp value>" }`,
            }),
      },
    };
  }

  /** The agent stamped the prepared request: sign in Turnkey, pay the seller. */
  async confirm(did: string, id: string, stamp: string, permitStamp?: string) {
    const wallet = await this.own.require(did);
    const payment = await this.prisma.walletPayment.findFirst({
      where: { id, walletId: wallet.id },
    });
    if (!payment) throw new NotFoundException('No such payment');
    if (payment.status !== 'prepared')
      throw new ConflictException(`This payment is ${payment.status}`);
    if (payment.validBefore.getTime() < Date.now() + 15_000) {
      await this.mark(payment.id, { status: 'expired' });
      throw new ConflictException('This payment expired; prepare it again');
    }
    const saved = payment.terms as {
      version: 1 | 2;
      accepted: Record<string, unknown>;
      maxTimeoutSeconds: number;
      upto?: unknown;
      permitRequest?: string;
    };
    if (saved.permitRequest && !permitStamp) {
      throw new BadRequestException(
        'This payment has two requests to stamp: send permitStamp, the stamp of permitRequest, with stamp',
      );
    }
    try {
      checkKeyStamp(stamp, wallet.ownerKey ?? '');
      if (saved.permitRequest) checkKeyStamp(permitStamp!, wallet.ownerKey ?? '');
    } catch (error) {
      if (error instanceof SelfAgentError) throw new BadRequestException(error.message);
      throw error;
    }
    const taken = await this.prisma.walletPayment.updateMany({
      where: { id: payment.id, status: 'prepared' },
      data: { status: 'signing' },
    });
    if (taken.count === 0) throw new ConflictException('This payment is already under way');

    let signature: `0x${string}`;
    let permitSignature: `0x${string}` | undefined;
    try {
      const result = await this.turnkey.submitKeyStamped(
        SIGN_RAW_PAYLOAD_PATH,
        payment.request,
        stamp,
      );
      signature = joinSignature(result.signRawPayloadResult);
      if (saved.permitRequest) {
        const leave = await this.turnkey.submitKeyStamped(
          SIGN_RAW_PAYLOAD_PATH,
          saved.permitRequest,
          permitStamp!,
        );
        permitSignature = joinSignature(leave.signRawPayloadResult);
      }
    } catch (error: any) {
      await this.mark(payment.id, { status: 'failed', error: String(error?.message ?? error) });
      if (error instanceof TurnkeyRequestError && error.status < 500) {
        throw new BadRequestException('Turnkey did not accept the stamp for this request');
      }
      throw new ServiceUnavailableException('The wallet could not sign; try again');
    }

    const terms: PaymentTerms = {
      version: saved.version,
      scheme: saved.upto ? 'upto' : 'exact',
      accepted: saved.accepted,
      amount: BigInt(payment.valueRaw),
      payTo: payment.payTo as `0x${string}`,
      maxTimeoutSeconds: saved.maxTimeoutSeconds,
    };
    const authorization: Authorization = {
      from: wallet.address as `0x${string}`,
      to: payment.payTo as `0x${string}`,
      value: BigInt(payment.valueRaw),
      validAfter: BigInt(Math.floor(payment.validAfter.getTime() / 1000)),
      validBefore: BigInt(Math.floor(payment.validBefore.getTime() / 1000)),
      nonce: payment.nonce as `0x${string}`,
    };
    const call = payment.call as { method: string; headers: Record<string, string>; body?: string };
    const url = await checkSellerUrl(payment.url).catch((e: Error) => {
      throw new BadRequestException(e.message);
    });
    const second = await callSeller(url, {
      ...call,
      headers: {
        ...call.headers,
        ...(saved.upto
          ? uptoHeader(terms, loadPlan(saved.upto), signature, permitSignature)
          : paymentHeader(terms, authorization, signature)),
      },
    }).catch((e: Error) => ({
      status: 0,
      headers: {} as Record<string, string>,
      body: e.message,
      truncated: false,
    }));
    const ok = second.status >= 200 && second.status < 300;
    const transaction = settledTransaction(second);
    const done = await this.prisma.walletPayment.update({
      where: { id: payment.id },
      data: { status: ok ? 'paid' : 'refused', httpStatus: second.status, txHash: transaction },
    });
    this.logger.log(
      `Agent ${did} paid ${formatUnits(terms.amount, 6)} USDC to ${url.origin}: ${second.status}`,
    );
    return {
      payment: describePayment(done),
      ...(ok
        ? {}
        : {
            note: 'The site did not accept the payment. The signed authorization stays valid until it expires unless the site uses it.',
          }),
      response: answer(second),
    };
  }

  private mark(id: string, data: Record<string, unknown>) {
    return this.prisma.walletPayment.update({ where: { id }, data }).catch(() => undefined);
  }
}

/** 409 `operation_conflict`: the key already belongs to a payment on other terms. */
function keyConflict(): ConflictException {
  return new ConflictException({
    statusCode: HttpStatus.CONFLICT,
    code: 'operation_conflict',
    message: OPERATION_CONFLICT,
  });
}

/** A payment as the agent sees it. */
export function describePayment(payment: WalletPayment) {
  return {
    id: payment.id,
    url: payment.url,
    amount: formatUnits(BigInt(payment.valueRaw), 6),
    currency: 'USDC',
    payTo: payment.payTo,
    status: payment.status,
    httpStatus: payment.httpStatus,
    transaction: payment.txHash,
    expiresAt: payment.validBefore,
    createdAt: payment.createdAt,
  };
}

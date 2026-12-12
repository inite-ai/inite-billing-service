import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Wallet, WalletPayment } from '@prisma/client';
import { formatUnits, parseUnits } from 'viem';
import { PrismaService } from '../common/services/prisma.service';
import { openKey, sealKey } from '../common/key-seal';
import { loadCryptoSettings } from '../adapters/crypto/crypto-config';
import { ApiKeyStamper } from '@turnkey/api-key-stamper';
import { RelayerKeys, newTurnkeyApiKey } from '../adapters/crypto/x402/relayer-key';
import { USDC_ABI, baseClient } from '../adapters/crypto/x402/relayer';
import {
  Authorization,
  X402_CHAIN,
  X402_NETWORK,
  typedDataPayload,
  usdcAddress,
} from '../adapters/crypto/x402/protocol';
import { TurnkeyRequestError, TurnkeyWallets } from './turnkey-wallets';
import { WalletService, joinSignature } from './wallet.service';
import {
  UptoPlan,
  loadPlan,
  planUpto,
  storePlan,
  uptoHeader,
  uptoPayloads,
  walletUptoEnabled,
} from './upto-pay';
import { SelfAgentError, checkKeyStamp, resolveAgentKey, selfAgentId } from './self-agent';
import { assertPayee } from './agent-payments.service';
import { boundNonce, randomNonce, validKey } from './payment-binding';
import {
  PaymentTerms,
  X402ClientError,
  callSeller,
  checkSellerUrl,
  paymentHeader,
  readTerms,
  settledTransaction,
} from './x402-client';
import { primaryIssuer } from '../auth/token-contract';

const SIGN_RAW_PAYLOAD_PATH = '/public/v1/submit/sign_raw_payload';
const BLOCKED_HEADERS = /^(host|cookie|authorization|proxy-|x-payment|payment-|content-length)/i;
/** How long a prepared payment waits for the agent's stamp. */
const STAMP_WINDOW_SECONDS = 10 * 60;

/** Who keeps the wallet's owner key: the agent, or INITE for it. */
export type Custody = 'own' | 'inite';

export interface SelfAgentPayInput {
  url: string;
  maxAmount: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  /** Repeating the call with the same key and the same request does not pay again. */
  idempotencyKey?: string;
  /** The DID of the agent being paid: its published addresses must include the one asked for. */
  payeeDid?: string;
}

/**
 * The wallet of an AI agent that exists on its own (self-agent.ts).
 *
 * The agent opens it with its INITE token. The sub-organization's only root
 * user is one key, kept by one of two:
 * - the agent ("own"): the P-256 key in its DID document. Paying is two
 *   calls: billing reads the seller's x402 terms and prepares the exact
 *   Turnkey request; the agent stamps it and sends the stamp back. Billing
 *   holds no key to this wallet and can move nothing on its own.
 * - INITE ("inite"), for an agent that can't keep a key (one that registered
 *   with a client secret): billing makes the key, keeps it, and stamps the
 *   agent's payments itself, so paying is one call.
 */
@Injectable()
export class SelfAgentWalletService {
  private readonly logger = new Logger(SelfAgentWalletService.name);
  private readonly turnkey = new TurnkeyWallets();
  private readonly keys: RelayerKeys;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly wallets: WalletService,
  ) {
    this.keys = new RelayerKeys(prisma);
  }

  /** INITE Auth's issuer: the only place agent DID documents are read from. */
  issuer(): string {
    return primaryIssuer(this.config);
  }

  /** A page a person opens to fund this wallet: address, QR, PIX. */
  fundUrl(address: string): string {
    const base = (this.config.get<string>('FRONTEND_URL') || 'https://billing.inite.ai').replace(
      /\/$/,
      '',
    );
    return `${base}/fund/${address}`;
  }

  async overview(did: string) {
    const wallet = await this.find(did);
    if (!wallet) {
      return {
        wallet: null,
        open: 'POST /v1/agent-wallet opens it: an address on Base. With a P-256 key in your DID document you own it; without one INITE keeps its key for you ({ "custody": "inite" } asks for that either way).',
      };
    }
    const [balance, payments] = await Promise.all([
      this.balance(wallet.address as `0x${string}`).catch(() => null),
      this.prisma.walletPayment.findMany({
        where: { walletId: wallet.id, status: { notIn: ['prepared', 'expired'] } },
        orderBy: { createdAt: 'desc' },
        take: 20,
      }),
    ]);
    return {
      wallet: {
        address: wallet.address,
        network: X402_NETWORK,
        asset: 'USDC',
        balance: balance === null ? null : formatUnits(balance, 6),
        custody: (wallet.ownerPrivateKey ? 'inite' : 'own') as Custody,
        ownerKey: wallet.ownerKey,
        // Whether anyone may look this address up by the agent's DID.
        published: wallet.addressPublished,
        createdAt: wallet.createdAt,
      },
      fund: `Send USDC on Base to ${wallet.address}, or give a person ${this.fundUrl(wallet.address)} (QR, PIX). Fees are paid by INITE; the wallet needs no ETH.`,
      fundUrl: this.fundUrl(wallet.address),
      payments: payments.map(describe),
    };
  }

  async open(did: string, custody?: Custody) {
    if (await this.find(did)) return this.overview(did);
    const access = await this.turnkeyAccess();
    if (!access) throw new ServiceUnavailableException('INITE wallets are not available yet');
    let agentKey: string | null;
    try {
      agentKey = await resolveAgentKey(did, this.issuer());
    } catch (error) {
      if (error instanceof SelfAgentError) throw new BadRequestException(error.message);
      throw error;
    }
    if (custody === 'own' && !agentKey) {
      throw new BadRequestException(
        'Your DID document has no P-256 key to own the wallet: register with private_key_jwt and an EC P-256 key, or let INITE keep the key (custody "inite")',
      );
    }
    // INITE keeps a key for an agent without one, or one that asks for it.
    const managed = custody === 'inite' || !agentKey ? newTurnkeyApiKey() : null;
    const ownerKey = managed ? managed.publicKey : agentKey!;
    let opened;
    try {
      opened = await this.turnkey.open(access.organizationId, access.key, {
        name: `inite-agent-wallet-${randomUUID()}`,
        ownerKey,
      });
    } catch (error: any) {
      this.logger.warn(`Could not open an agent wallet: ${error?.message}`);
      throw new BadRequestException('The wallet could not be created with this key');
    }
    try {
      await this.prisma.wallet.create({
        data: {
          ownerDid: did,
          ownerKey,
          ownerPrivateKey: managed ? sealKey(managed.privateKey, managed.publicKey) : null,
          subOrganizationId: opened.subOrganizationId,
          turnkeyWalletId: opened.turnkeyWalletId,
          address: opened.address,
        },
      });
    } catch (error: any) {
      if (error?.code !== 'P2002') throw error;
      this.logger.warn(`Second wallet opened for one agent; ${opened.subOrganizationId} unused`);
    }
    this.logger.log(`Agent wallet opened: ${opened.address}`);
    return this.overview(did);
  }

  /**
   * Pay an x402 URL. With an INITE-kept key this is the whole payment; with
   * the agent's own key it returns the request to stamp (then `confirm`).
   */
  async pay(did: string, input: SelfAgentPayInput) {
    const prepared = await this.prepare(did, input);
    const wallet = await this.require(did);
    if (!prepared.payment || !wallet.ownerPrivateKey) return prepared;
    // Already paid under this key: there is nothing to stamp.
    if (!('request' in prepared.payment)) return prepared;
    const leave = (prepared.payment as { permitRequest?: string }).permitRequest;
    return this.confirm(
      did,
      prepared.payment.id,
      await this.stampFor(wallet, prepared.payment.request),
      leave ? await this.stampFor(wallet, leave) : undefined,
    );
  }

  /** Send USDC out; one call with an INITE-kept key, else the request to stamp. */
  async withdraw(did: string, input: { to: string; amount: string }) {
    const wallet = await this.require(did);
    const prepared = await this.wallets.prepareWithdrawal(did, input);
    if (!wallet.ownerPrivateKey) return prepared;
    return this.wallets.confirmWithdrawal(
      did,
      prepared.id,
      await this.stampFor(wallet, prepared.request),
    );
  }

  private async stampFor(wallet: Wallet, body: string): Promise<string> {
    const stamp = await new ApiKeyStamper({
      apiPublicKey: wallet.ownerKey!,
      apiPrivateKey: openKey(wallet.ownerPrivateKey!, wallet.ownerKey!),
    }).stamp(body);
    return stamp.stampHeaderValue;
  }

  /**
   * Ask the seller, read its x402 terms, and prepare the payment for the
   * agent's stamp. A seller that does not ask for payment is answered as is.
   */
  async prepare(did: string, input: SelfAgentPayInput) {
    const wallet = await this.require(did);
    let max: bigint;
    try {
      max = parseUnits(String(input.maxAmount ?? ''), 6);
    } catch {
      throw new BadRequestException('maxAmount is a USDC amount, e.g. "2.50"');
    }
    if (input.idempotencyKey !== undefined && !validKey(input.idempotencyKey)) {
      throw new BadRequestException('idempotencyKey is 16 to 128 characters, no spaces');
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
    const balance = await this.balance(wallet.address as `0x${string}`);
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
      nonce: input.idempotencyKey
        ? boundNonce({
            payer: wallet.id,
            from: wallet.address,
            method: call.method,
            url: url.toString(),
            body: input.body,
            asset: usdcAddress(),
            payTo: terms.payTo,
            value: terms.amount,
            key: input.idempotencyKey,
            ...(terms.scheme === 'upto' ? { scheme: 'upto' as const } : {}),
          })
        : randomNonce(),
    };
    // Under an idempotency key the nonce is the request's own, so a repeat
    // finds the first payment. One already paid is returned as it is; USDC
    // would settle that nonce only once anyway.
    const earlier = input.idempotencyKey
      ? await this.prisma.walletPayment.findFirst({
          where: { walletId: wallet.id, nonce: authorization.nonce },
        })
      : null;
    if (earlier && ['paid', 'signing'].includes(earlier.status)) {
      return { payment: { ...describe(earlier), replayed: true } };
    }
    const signRequest = (payload: string) =>
      JSON.stringify({
        type: 'ACTIVITY_TYPE_SIGN_RAW_PAYLOAD_V2',
        timestampMs: String(Date.now()),
        organizationId: wallet.subOrganizationId,
        parameters: {
          signWith: wallet.address,
          payload,
          encoding: 'PAYLOAD_ENCODING_EIP712',
          hashFunction: 'HASH_FUNCTION_NO_OP',
        },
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
      : await this.prisma.walletPayment.create({ data });
    return {
      payment: {
        ...describe(payment),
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
    const wallet = await this.require(did);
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
      payment: describe(done),
      ...(ok
        ? {}
        : {
            note: 'The site did not accept the payment. The signed authorization stays valid until it expires unless the site uses it.',
          }),
      response: answer(second),
    };
  }

  /**
   * Publish, or stop publishing, the wallet's address under the agent's DID.
   * The agent's choice: the address receives money, and the link from a DID
   * to it is public once published.
   */
  async publish(did: string, published: boolean) {
    const wallet = await this.find(did);
    if (!wallet) throw new NotFoundException('The agent has no wallet yet: POST /v1/agent-wallet');
    await this.prisma.wallet.update({
      where: { id: wallet.id },
      data: { addressPublished: published },
    });
    return {
      published,
      addresses: published ? this.addressesOf(wallet) : [],
      lookup: this.lookupUrl(did),
    };
  }

  /** Where anyone reads an agent's published addresses: the URL its DID document points to. */
  lookupUrl(did: string): string {
    const base = (this.config.get<string>('FRONTEND_URL') || 'https://billing.inite.ai').replace(
      /\/$/,
      '',
    );
    return `${base}/v1/agent-payment-addresses?did=${encodeURIComponent(did)}`;
  }

  /**
   * The addresses an agent published, for whoever is about to pay it. Null
   * for an agent that published none, has no wallet, or is not an agent of
   * this issuer: one answer for all three, so the lookup does not say which
   * agents hold a wallet.
   */
  async paymentAddresses(did: string) {
    if (typeof did !== 'string' || !selfAgentId(did, this.issuer())) return null;
    const wallet = await this.find(did);
    if (!wallet?.addressPublished) return null;
    return { did, addresses: this.addressesOf(wallet) };
  }

  private addressesOf(wallet: Wallet) {
    return [
      {
        network: X402_NETWORK,
        asset: `${X402_NETWORK}/erc20:${usdcAddress().toLowerCase()}`,
        address: wallet.address,
      },
    ];
  }

  private find(did: string): Promise<Wallet | null> {
    return this.prisma.wallet.findUnique({ where: { ownerDid: did } });
  }

  private async require(did: string): Promise<Wallet> {
    const wallet = await this.find(did);
    if (!wallet) throw new NotFoundException('No wallet yet: POST /v1/agent-wallet opens it');
    if (!wallet.ownerKey) throw new ConflictException('This wallet belongs to a person');
    return wallet;
  }

  private mark(id: string, data: Record<string, unknown>) {
    return this.prisma.walletPayment.update({ where: { id }, data }).catch(() => undefined);
  }

  private async turnkeyAccess() {
    const settings = await loadCryptoSettings(this.prisma);
    const organizationId = settings?.x402.organizationId;
    if (!organizationId) return null;
    const key = await this.keys.current();
    return key ? { organizationId, key } : null;
  }

  async balance(address: `0x${string}`): Promise<bigint> {
    const settings = await loadCryptoSettings(this.prisma);
    return baseClient(settings?.rpcUrls[X402_CHAIN]).readContract({
      address: usdcAddress(),
      abi: USDC_ABI,
      functionName: 'balanceOf',
      args: [address],
    });
  }
}

function describe(payment: WalletPayment) {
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

function answer(response: {
  status: number;
  headers: Record<string, string>;
  body: string;
  truncated?: boolean;
}) {
  return {
    status: response.status,
    contentType: response.headers['content-type'] ?? null,
    body: response.body,
    ...(response.truncated ? { truncated: true } : {}),
  };
}

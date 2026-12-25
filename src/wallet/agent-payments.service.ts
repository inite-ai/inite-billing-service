import { createHash } from 'node:crypto';
import { lockFundingWallet, sharedLimitExceeded } from './agent-budget';
import { Injectable, Logger } from '@nestjs/common';
import type { Wallet, WalletAgent } from '@prisma/client';
import { formatUnits, parseUnits } from 'viem';
import { PrismaService } from '../common/services/prisma.service';
import { loadCryptoSettings } from '../adapters/crypto/crypto-config';
import { USDC_ABI, baseClient } from '../adapters/crypto/x402/relayer';
import {
  Authorization,
  X402_CHAIN,
  typedDataPayload,
  usdcAddress,
} from '../adapters/crypto/x402/protocol';
import { AgentLimits, usdc } from './agent-limits';
import { AgentContext, WalletAgentsService, dayAgo, startOfMonth } from './wallet-agents.service';
import { TurnkeyWallets } from './turnkey-wallets';
import { joinSignature } from './wallet.service';
import { boundNonce, validKey } from './payment-binding';
import { boundNonce as termsNonce } from '../mcp/paid-calls';
import {
  PaymentTerms,
  X402ClientError,
  callSeller,
  checkSellerUrl,
  paymentHeader,
  readTerms,
  settledAmount,
  settledTransaction,
} from './x402-client';
import { PayeeDidError, isPayeeOf } from './payee-did';
import {
  TermsMismatch,
  statedTermsHash,
  toolCallText,
  toolMeta,
  toolTerms,
  validToolKey,
} from './tool-payment';
import {
  UptoPlan,
  planUpto,
  uptoHeader,
  uptoNonceUsed,
  uptoPayloads,
  walletUptoEnabled,
} from './upto-pay';
import { X402_NETWORK } from '../adapters/crypto/x402/protocol';

const SIGN_RAW_PAYLOAD_PATH = '/public/v1/submit/sign_raw_payload';
/** Headers an agent may not set on the request billing makes for it. */
const BLOCKED_HEADERS = /^(host|cookie|authorization|proxy-|x-payment|payment-|content-length)/i;

export interface ToolPaymentInput {
  /** The MCP server's URL, as the agent calls it. */
  server: string;
  tool: string;
  arguments?: unknown;
  /** What the server answered to the unpaid call: x402's PaymentRequired, or a paid-calls refusal's data. */
  paymentRequired: unknown;
  maxAmount: string;
  /** The key of this call, also sent as the call's `operationKey`. */
  operationKey: string;
  payeeDid?: string;
}

export interface PayInput {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  /** The most the agent agrees to pay, in USDC. */
  maxAmount: string;
  /** Repeating the call with the same key and the same request does not pay again. */
  operationKey: string;
  /**
   * The DID of the agent being paid. When given, the address the site names
   * must be one that DID published, or nothing is paid.
   */
  payeeDid?: string;
}

/**
 * The payer named who it means to pay: the address in the terms must be one
 * that DID published. A DID that cannot be read refuses the payment too:
 * the check was asked for, and an unreadable document proves nothing.
 */
export async function assertPayee(
  payeeDid: string | undefined,
  payTo: string,
  refuse: (reason: string, message: string) => never,
): Promise<void> {
  if (payeeDid === undefined) return;
  let listed: boolean;
  try {
    listed = await isPayeeOf(payeeDid, payTo, X402_NETWORK);
  } catch (error) {
    if (error instanceof PayeeDidError) {
      return refuse('payee_unverified', `${payeeDid} could not be checked: ${error.message}`);
    }
    throw error;
  }
  if (!listed) {
    refuse(
      'payee_address_mismatch',
      `The site asks to pay ${payTo}, which ${payeeDid} does not list among its payment addresses`,
    );
  }
}

/** Thrown with an answer for the agent: why nothing was paid. */
export class PaymentRefused extends Error {
  constructor(
    readonly reason: string,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

/**
 * An agent paying from the person's wallet on any site that takes x402.
 *
 * Billing makes the request; on 402 it reads the terms, checks them against
 * what the agent agreed to and the limits the person set, signs a USDC
 * transfer authorization with the agent's own Turnkey key (whose policy caps
 * one payment by itself) and repeats the request with it. The seller puts the
 * authorization on chain. Every payment is logged, and counts towards the day
 * and month while it can still be used.
 */
@Injectable()
export class AgentPaymentsService {
  private readonly logger = new Logger(AgentPaymentsService.name);
  private readonly turnkey = new TurnkeyWallets();

  constructor(
    private readonly prisma: PrismaService,
    private readonly agents: WalletAgentsService,
  ) {}

  /** Balance, limits and what is left of them. */
  async balance(context: AgentContext) {
    const { wallet, agent } = await this.agents.enter(context);
    const described = await this.agents.describe(agent);
    const balance = await this.usdcBalance(wallet.address as `0x${string}`).catch(() => null);
    const limits = described.limits;
    return {
      address: wallet.address,
      network: 'Base (eip155:8453)',
      asset: 'USDC',
      balance: balance === null ? null : formatUnits(balance, 6),
      status: agent.status,
      ...(agent.status === 'pending'
        ? { approve: `The wallet owner approves this agent at ${this.agents.accountUrl()}` }
        : {}),
      limits,
      spent: described.spent,
      ...(limits
        ? {
            left: {
              today: left(limits.daily, described.spent.today),
              month: left(limits.monthly, described.spent.month),
            },
          }
        : {}),
    };
  }

  /** The agent's recent payments. */
  async history(context: AgentContext) {
    const { agent } = await this.agents.enter(context);
    const rows = await this.prisma.walletAgentPayment.findMany({
      where: { agentId: agent.id },
      orderBy: { createdAt: 'desc' },
      take: 20,
    });
    return rows.map((row) => ({
      url: row.url,
      amount: formatUnits(BigInt(row.valueRaw), 6),
      payTo: row.payTo,
      status: row.status,
      transaction: row.txHash,
      at: row.createdAt,
    }));
  }

  async pay(context: AgentContext, input: PayInput) {
    const { wallet, agent } = await this.agents.enter(context);
    if (agent.status !== 'active') {
      throw new PaymentRefused(
        'needs_approval',
        `The wallet owner has not approved this agent yet. They do it at ${this.agents.accountUrl()}; try again after.`,
      );
    }
    const limits = agent.limits as unknown as AgentLimits;
    let max: bigint;
    try {
      max = parseUnits(String(input.maxAmount ?? ''), 6);
    } catch {
      throw new PaymentRefused('invalid_max_amount', 'maxAmount is a USDC amount, e.g. "2.50"');
    }
    if (!validKey(input.operationKey)) {
      throw new PaymentRefused(
        'invalid_operation_key',
        'operationKey is 16 to 128 characters, no spaces',
      );
    }
    const url = await checkSellerUrl(input.url).catch((e: Error) => {
      throw new PaymentRefused('invalid_url', e.message);
    });
    if (limits.merchants?.length && !limits.merchants.includes(url.origin)) {
      throw new PaymentRefused(
        'merchant_not_allowed',
        `${url.origin} is not among the sites this agent may pay`,
      );
    }

    const request = {
      method: (input.method ?? 'GET').toUpperCase(),
      headers: Object.fromEntries(
        Object.entries(input.headers ?? {}).filter(([name]) => !BLOCKED_HEADERS.test(name)),
      ),
      body: input.body,
    };
    const first = await callSeller(url, request).catch((e: Error) => {
      throw new PaymentRefused('site_unreachable', `The site did not answer: ${e.message}`);
    });
    if (first.status !== 402) return { paid: null, response: answer(first) };

    let terms: PaymentTerms;
    try {
      terms = readTerms(first, { upto: walletUptoEnabled() });
    } catch (e) {
      if (e instanceof X402ClientError) throw new PaymentRefused('unsupported_terms', e.message);
      throw e;
    }
    const { amount, authorization, plan, payment, replayed, signature, permitSignature } =
      await this.authorize(wallet, agent, limits, {
        url,
        terms,
        max,
        method: request.method,
        body: request.body,
        key: input.operationKey,
        payeeDid: input.payeeDid,
      });

    const second = await callSeller(url, {
      ...request,
      headers: {
        ...request.headers,
        ...(plan
          ? uptoHeader(terms, plan, signature, permitSignature)
          : paymentHeader(terms, authorization, signature)),
      },
    }).catch((e: Error) => ({ status: 0, headers: {}, body: e.message, truncated: false }));
    const ok = second.status >= 200 && second.status < 300;
    const transaction = settledTransaction(second);
    // A payment already made stays made, whatever the seller says to its repeat.
    if (!replayed) {
      await this.mark(payment.id, {
        status: ok ? 'paid' : 'refused',
        httpStatus: second.status,
        txHash: transaction,
      });
    }
    await this.prisma.walletAgent.update({
      where: { id: agent.id },
      data: { lastUsedAt: new Date() },
    });
    this.logger.log(
      `Agent ${agent.agentDid} ${replayed ? 'repeated a payment of' : 'paid'} ${amount} USDC to ${url.origin}: ${second.status}`,
    );

    if (replayed) {
      return {
        paid: {
          amount,
          currency: 'USDC',
          payTo: terms.payTo,
          transaction: payment.txHash ?? transaction,
          replayed: true,
        },
        note: 'This request was already paid for under this operationKey. The same authorization was sent again; it can be settled only once, and nothing more was counted against the limits.',
        response: answer(second),
      };
    }
    // For a price that was a maximum, what the seller says it took. The
    // limits counted the maximum, which is what was signed.
    const settled = plan ? settledAmount(second, terms.amount) : null;
    return {
      paid: ok
        ? {
            amount,
            currency: 'USDC',
            payTo: terms.payTo,
            transaction,
            ...(plan ? { basis: 'max', ...(settled !== null ? { settled } : {}) } : {}),
          }
        : null,
      ...(ok
        ? {}
        : {
            note: 'The site did not accept the payment. The signed authorization stays counted against the limits until it expires unless the site uses it.',
          }),
      response: answer(second),
    };
  }

  /**
   * Sign the payment for one MCP tool call the agent is about to make. The
   * agent called the tool, was refused with x402 terms, and brings them here;
   * it gets back what to put in the call's `_meta` and sends the call itself
   * (see tool-payment.ts for why the wallet does not).
   *
   * Under the same limits as `pay`, and bound to the call: the nonce is a
   * digest of the server, the tool, the arguments, the terms and the key, so
   * the same call under the same key signs the same payment again and is
   * counted once.
   */
  async signToolPayment(context: AgentContext, input: ToolPaymentInput) {
    const { wallet, agent } = await this.agents.enter(context);
    if (agent.status !== 'active') {
      throw new PaymentRefused(
        'needs_approval',
        `The wallet owner has not approved this agent yet. They do it at ${this.agents.accountUrl()}; try again after.`,
      );
    }
    const limits = agent.limits as unknown as AgentLimits;
    let max: bigint;
    try {
      max = parseUnits(String(input.maxAmount ?? ''), 6);
    } catch {
      throw new PaymentRefused('invalid_max_amount', 'maxAmount is a USDC amount, e.g. "2.50"');
    }
    if (!validToolKey(input.operationKey)) {
      throw new PaymentRefused(
        'invalid_operation_key',
        'operationKey is 16 to 128 letters, digits, hyphens or underscores, and a new one for each call',
      );
    }
    if (typeof input.tool !== 'string' || !input.tool) {
      throw new PaymentRefused('invalid_tool', 'tool is the name of the tool being called');
    }
    const url = await checkSellerUrl(input.server).catch((e: Error) => {
      throw new PaymentRefused('invalid_url', e.message);
    });
    if (limits.merchants?.length && !limits.merchants.includes(url.origin)) {
      throw new PaymentRefused(
        'merchant_not_allowed',
        `${url.origin} is not among the sites this agent may pay`,
      );
    }
    let terms: PaymentTerms;
    try {
      terms = toolTerms(input.paymentRequired, { upto: walletUptoEnabled() });
    } catch (e) {
      if (e instanceof X402ClientError) throw new PaymentRefused('unsupported_terms', e.message);
      throw e;
    }
    let named: string | undefined;
    try {
      named = statedTermsHash(
        input.paymentRequired,
        { tool: input.tool, arguments: input.arguments },
        terms,
      );
    } catch (e) {
      if (e instanceof TermsMismatch) throw new PaymentRefused('terms_mismatch', e.message);
      throw e;
    }
    const signed = await this.authorize(wallet, agent, limits, {
      url,
      terms,
      max,
      method: 'MCP',
      body: toolCallText(input.tool, input.arguments),
      key: input.operationKey,
      payeeDid: input.payeeDid,
      bind: named,
    });
    await this.prisma.walletAgent.update({
      where: { id: agent.id },
      data: { lastUsedAt: new Date() },
    });
    this.logger.log(
      `Agent ${agent.agentDid} signed ${signed.amount} USDC for ${input.tool} at ${url.origin}`,
    );
    const header = signed.plan
      ? uptoHeader(terms, signed.plan, signed.signature, signed.permitSignature)
      : paymentHeader(terms, signed.authorization, signed.signature);
    return {
      // Goes into the call's `params._meta` as it is.
      meta: toolMeta({
        header,
        key: input.operationKey,
        max: terms.amount,
        termsHash: named,
        bound: Boolean(named),
      }),
      signed: {
        amount: signed.amount,
        currency: 'USDC',
        payTo: terms.payTo,
        ...(signed.plan ? { basis: 'max' } : {}),
        validUntil: new Date(Number(signed.authorization.validBefore) * 1000).toISOString(),
        ...(signed.replayed ? { replayed: true } : {}),
      },
      note: signed.replayed
        ? 'This call was already paid for under this operationKey. The same payment was signed again; it can be settled only once.'
        : 'Signed, not yet paid: send the tool call again with `meta` merged into its params._meta. The amount counts against the limits until the server settles it or it expires.',
    };
  }

  /**
   * Everything between a seller's terms and a signature: the payee, the
   * agent's limits, the wallet's balance, the record under the per-agent
   * lock, and the signing. The same for a request the wallet makes itself
   * and for a payment it signs for a call the agent makes.
   */
  private async authorize(
    wallet: Wallet,
    agent: WalletAgent,
    limits: AgentLimits,
    call: {
      url: URL;
      terms: PaymentTerms;
      max: bigint;
      method: string;
      body?: string;
      key: string;
      payeeDid?: string;
      /**
       * The hash of the terms the seller stated and the wallet checked
       * against the call. With it the nonce is the public one of paid-calls
       * (`boundNonce`), so the signature covers those terms and anyone can
       * check that it does.
       */
      bind?: string;
    },
  ) {
    const { url, terms, max } = call;
    const amount = formatUnits(terms.amount, 6);
    // The agent's key signs only what its Turnkey policy allows, and a policy
    // from before this was possible allows exact payments alone.
    if (terms.scheme === 'upto' && limits.upto !== true) {
      throw new PaymentRefused(
        'upto_not_approved',
        `${url.origin} prices this request as a maximum (up to ${amount} USDC). This agent was approved for exact payments only; the wallet owner approves it again at ${this.agents.accountUrl()}.`,
        { amount, payTo: terms.payTo },
      );
    }
    await assertPayee(call.payeeDid, terms.payTo, (reason, message) => {
      throw new PaymentRefused(reason, message, { amount, payTo: terms.payTo });
    });
    // The origin says who asked; payTo says who is paid. A site on the list
    // that names another address is refused when the person listed addresses.
    if (limits.payees?.length && !limits.payees.includes(terms.payTo.toLowerCase())) {
      throw new PaymentRefused(
        'payee_not_allowed',
        `${url.origin} asks to pay ${terms.payTo}, which is not among the addresses this agent may pay`,
        { amount, payTo: terms.payTo },
      );
    }
    if (terms.amount > max) {
      throw new PaymentRefused(
        'over_max_amount',
        `The site asks ${amount} USDC, more than maxAmount`,
        { amount },
      );
    }
    if (terms.amount > usdc(limits.perPayment)) {
      throw new PaymentRefused(
        'over_payment_limit',
        `${amount} USDC is over this agent's limit of ${limits.perPayment} per payment`,
        { amount },
      );
    }
    const balance = await this.usdcBalance(wallet.address as `0x${string}`);
    if (balance < terms.amount) {
      throw new PaymentRefused(
        'insufficient_funds',
        `The wallet holds ${formatUnits(balance, 6)} USDC; the site asks ${amount}. The owner can top it up at ${this.agents.accountUrl()}`,
      );
    }

    const now = Math.floor(Date.now() / 1000);
    const authorization: Authorization = {
      from: wallet.address as `0x${string}`,
      to: terms.payTo,
      value: terms.amount,
      validAfter: BigInt(now - 60),
      validBefore: BigInt(now + terms.maxTimeoutSeconds),
      nonce: call.bind
        ? termsNonce(call.bind, call.key)
        : boundNonce({
            payer: agent.id,
            from: wallet.address,
            method: call.method,
            url: url.toString(),
            body: call.body,
            asset: usdcAddress(),
            payTo: terms.payTo,
            value: terms.amount,
            key: call.key,
            ...(terms.scheme === 'upto' ? { scheme: 'upto' as const } : {}),
          }),
    };
    // A price that is a maximum: the same nonce and window, signed as a
    // Permit2 transfer, with the wallet's leave for Permit2 when the chain
    // has none. The whole maximum counts against the limits.
    let plan: UptoPlan | null = null;
    if (terms.scheme === 'upto') {
      try {
        plan = await planUpto(await this.client(), {
          from: authorization.from,
          terms,
          nonce: authorization.nonce,
          validAfter: authorization.validAfter,
          deadline: authorization.validBefore,
        });
      } catch (e) {
        if (e instanceof X402ClientError) {
          throw new PaymentRefused('permit2_not_approved', e.message, { amount });
        }
        throw e;
      }
    }
    await this.reconcile(wallet);
    const { payment, replayed } = await this.reserve(agent, limits, {
      operationHash:
        call.method === 'MCP'
          ? createHash('sha256')
              .update(JSON.stringify([wallet.id, call.key]))
              .digest('hex')
          : null,
      url,
      terms,
      authorization,
    });

    let signature: `0x${string}`;
    let permitSignature: `0x${string}` | undefined;
    try {
      if (plan) {
        const payloads = uptoPayloads(plan);
        signature = await this.signPayload(wallet, agent, payloads.payment);
        if (payloads.permit) {
          permitSignature = await this.signPayload(wallet, agent, payloads.permit);
        }
      } else {
        signature = await this.sign(wallet, agent, authorization);
      }
    } catch (error: any) {
      // A lost signer response or a failed retry cannot rule out another
      // usable signature. Keep the reservation until nonce reconciliation.
      this.logger.warn(`Agent ${agent.agentDid} could not sign: ${error?.message}`);
      throw new PaymentRefused('signing_failed', 'The wallet refused to sign this payment');
    }
    return { amount, authorization, plan, payment, replayed, signature, permitSignature };
  }

  /**
   * Record the payment before it is signed, under a wallet lock, so two
   * payments at once cannot both fit the same room in the day and month limits.
   *
   * A payment under an operation key has a nonce derived from the request,
   * so its repeat finds the first one's row. That row is used again instead
   * of a second one: counted once, and `replayed` if it was already paid.
   */
  private async reserve(
    agent: WalletAgent,
    limits: AgentLimits,
    input: {
      operationHash: string | null;
      url: URL;
      terms: PaymentTerms;
      authorization: Authorization;
    },
  ) {
    const amount = input.terms.amount;
    const validBefore = new Date(Number(input.authorization.validBefore) * 1000);
    return this.prisma.$transaction(async (tx) => {
      await lockFundingWallet(tx, agent.walletId);
      const { operationHash } = input;
      const earlier = await tx.walletAgentPayment.findFirst({
        where: {
          OR: [{ nonce: input.authorization.nonce }, ...(operationHash ? [{ operationHash }] : [])],
        },
      });
      if (
        earlier &&
        (earlier.agentId !== agent.id ||
          earlier.nonce !== input.authorization.nonce ||
          (earlier.operationHash && earlier.operationHash !== operationHash))
      ) {
        throw new PaymentRefused(
          'operation_conflict',
          'This payment cannot be signed for this operation. Check the original outcome.',
        );
      }
      const now = new Date();
      // Still counted against the limits: paid, being signed, or refused but usable.
      const counted =
        earlier &&
        (earlier.status === 'paid' ||
          earlier.status === 'signing' ||
          (earlier.status === 'refused' && earlier.validBefore > now));
      if (earlier && counted) {
        if (earlier.status === 'paid') return { payment: earlier, replayed: true };
        // Every repeat signs its own window, and all of those signatures are
        // usable. The row keeps the latest end among them, whichever repeat
        // got here last, or `reconcile` would call the payment expired while
        // a signature already handed out can still land.
        const payment = await tx.walletAgentPayment.update({
          where: { id: earlier.id },
          data: {
            status: 'signing',
            validBefore: earlier.validBefore > validBefore ? earlier.validBefore : validBefore,
            operationHash,
          },
        });
        return { payment, replayed: false };
      }
      if (earlier?.status === 'refused') {
        throw new PaymentRefused(
          'payment_unresolved',
          'The previous authorization still needs reconciliation',
        );
      }
      const windows = { day: dayAgo(now), month: startOfMonth(now) };
      const exceeded = await sharedLimitExceeded(tx, agent.walletId, amount, windows);
      if (exceeded)
        throw new PaymentRefused(
          'over_wallet_' + exceeded + '_limit',
          'This payment exceeds the shared wallet ' + exceeded + ' limit',
        );
      const [today, month] = await Promise.all([
        this.agents.spentSince(agent.id, windows.day, tx),
        this.agents.spentSince(agent.id, windows.month, tx),
      ]);
      if (today + amount > usdc(limits.daily)) {
        throw new PaymentRefused(
          'over_daily_limit',
          `This would pass the agent's limit of ${limits.daily} a day (${formatUnits(today, 6)} spent)`,
        );
      }
      if (month + amount > usdc(limits.monthly)) {
        throw new PaymentRefused(
          'over_monthly_limit',
          `This would pass the agent's limit of ${limits.monthly} a month (${formatUnits(month, 6)} spent)`,
        );
      }
      // Expired or failed under the same key: no longer counted, so it takes its room again.
      if (earlier) {
        const payment = await tx.walletAgentPayment.update({
          where: { id: earlier.id },
          data: { status: 'signing', validBefore, operationHash, error: null, createdAt: now },
        });
        return { payment, replayed: false };
      }
      const payment = await tx.walletAgentPayment.create({
        data: {
          agentId: agent.id,
          operationHash,
          url: input.url.toString().slice(0, 2000),
          merchant: input.url.origin,
          payTo: input.terms.payTo,
          valueRaw: amount.toString(),
          nonce: input.authorization.nonce,
          validBefore,
          description: input.terms.description?.slice(0, 500),
        },
      });
      return { payment, replayed: false };
    });
  }

  /**
   * Payments whose authorization has expired without a known end: settle
   * them from the chain. Used after all (the seller put it on chain late) →
   * paid; otherwise expired, and no longer counted.
   *
   * That is a payment the seller refused, and one left at `signing`: the
   * process stopped between the record and the seller's answer. Without the
   * second, such a row counted against the day and the month for good.
   */
  private async reconcile(wallet: Wallet) {
    const lapsed = await this.prisma.walletAgentPayment.findMany({
      where: {
        agent: { walletId: wallet.id, kind: 'agent' },
        status: { in: ['refused', 'signing'] },
        validBefore: { lte: new Date() },
      },
      take: 10,
    });
    if (lapsed.length === 0) return;
    const client = await this.client();
    for (const row of lapsed) {
      // An exact payment spends a USDC nonce, one priced as a maximum a
      // Permit2 nonce; the row's nonce is one or the other.
      const used = await Promise.all([
        client.readContract({
          address: usdcAddress(),
          abi: USDC_ABI,
          functionName: 'authorizationState',
          args: [wallet.address as `0x${string}`, row.nonce as `0x${string}`],
        }),
        uptoNonceUsed(client, wallet.address as `0x${string}`, row.nonce as `0x${string}`),
      ])
        .then(([exact, upto]) => exact || upto)
        .catch(() => null);
      // A concurrent retry may have extended this authorization during the RPC.
      if (used !== null)
        await this.prisma.walletAgentPayment.updateMany({
          where: {
            id: row.id,
            status: row.status,
            validBefore: row.validBefore,
            updatedAt: row.updatedAt,
          },
          data: { status: used ? 'paid' : 'expired' },
        });
    }
  }

  /** The agent's own key signs, in the person's wallet, under the agent's Turnkey policy. */
  async sign(wallet: Wallet, agent: WalletAgent, authorization: Authorization) {
    return this.signPayload(wallet, agent, typedDataPayload(authorization));
  }

  private async client() {
    const settings = await loadCryptoSettings(this.prisma);
    return baseClient(settings?.rpcUrls[X402_CHAIN]);
  }

  /** EIP-712 text, signed by the agent's key; Turnkey refuses what the policy does not allow. */
  private async signPayload(wallet: Wallet, agent: WalletAgent, payload: string) {
    if (!agent.apiPublicKey || !agent.apiPrivateKey) throw new Error('The agent has no key');
    const body = JSON.stringify({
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
    const result = await this.turnkey.submitWithKey(SIGN_RAW_PAYLOAD_PATH, body, {
      publicKey: agent.apiPublicKey,
      privateKey: agent.apiPrivateKey,
    });
    return joinSignature(result.signRawPayloadResult);
  }

  private mark(id: string, data: Record<string, unknown>) {
    return this.prisma.walletAgentPayment.update({ where: { id }, data }).catch(() => undefined);
  }

  /** Whether the chain has used an authorization, and the chain's own time. */
  async authorization(
    from: `0x${string}`,
    nonce: `0x${string}`,
  ): Promise<{ used: boolean; now: Date }> {
    const settings = await loadCryptoSettings(this.prisma);
    const client = baseClient(settings?.rpcUrls[X402_CHAIN]);
    // One block for both answers: unused in it, and its time.
    const block = await client.getBlock({ blockTag: 'latest' });
    const used = await client.readContract({
      address: usdcAddress(),
      abi: USDC_ABI,
      functionName: 'authorizationState',
      args: [from, nonce],
      blockNumber: block.number,
    });
    return { used, now: new Date(Number(block.timestamp) * 1000) };
  }

  async usdcBalance(address: `0x${string}`): Promise<bigint> {
    const settings = await loadCryptoSettings(this.prisma);
    return baseClient(settings?.rpcUrls[X402_CHAIN]).readContract({
      address: usdcAddress(),
      abi: USDC_ABI,
      functionName: 'balanceOf',
      args: [address],
    });
  }
}

function left(limit: string, spent: string): string {
  const rest = usdc(limit) - parseUnits(spent, 6);
  return formatUnits(rest > 0n ? rest : 0n, 6);
}

/** The seller's answer as the agent sees it. */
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

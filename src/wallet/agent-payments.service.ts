import { Injectable, Logger } from '@nestjs/common';
import type { Wallet, WalletAgent } from '@prisma/client';
import { formatUnits, parseUnits } from 'viem';
import { PrismaService } from '../common/services/prisma.service';
import { Authorization, typedDataPayload } from '../adapters/crypto/x402/protocol';
import { AgentLimits, usdc } from './agent-limits';
import { AgentPaymentAuthorizer } from './agent-payment-authorizer';
import { AgentPaymentReservations } from './agent-payment-reservations';
import { AgentContext, WalletAgentsService } from './wallet-agents.service';
import { TurnkeyWallets } from './turnkey-wallets';
import { SIGN_RAW_PAYLOAD_PATH, joinSignature, signRawPayloadRequest } from './turnkey-sign';
import { authorizationState, usdcBalanceOf, walletChainClient } from './wallet-chain';
import { PaymentRefused } from './payment-refusal';
import { BLOCKED_HEADERS, answer } from './seller-call';
import { validKey } from './payment-binding';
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
import {
  TermsMismatch,
  statedTermsHash,
  toolCallText,
  toolMeta,
  toolTerms,
  validToolKey,
} from './tool-payment';
import { uptoHeader, walletUptoEnabled } from './upto-pay';

export { PaymentRefused, assertPayee } from './payment-refusal';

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

  private readonly authorizer: AgentPaymentAuthorizer;
  private readonly reservations: AgentPaymentReservations;

  constructor(
    private readonly prisma: PrismaService,
    private readonly agents: WalletAgentsService,
  ) {
    // The parts ask this service for the chain and the signature each time,
    // so what a test (or a subclass) puts in their place is what they get.
    this.reservations = new AgentPaymentReservations(prisma, agents, () => this.client());
    this.authorizer = new AgentPaymentAuthorizer(agents, this.reservations, this.logger, {
      usdcBalance: (address) => this.usdcBalance(address),
      client: () => this.client(),
      sign: (wallet, agent, authorization) => this.sign(wallet, agent, authorization),
      signPayload: (wallet, agent, payload) => this.signPayload(wallet, agent, payload),
    });
  }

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
      await this.authorizer.authorize(wallet, agent, limits, {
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
    const { settled: made } = replayed
      ? { settled: true }
      : await this.reservations.conclude(wallet, payment, {
          ok,
          httpStatus: second.status,
          txHash: transaction,
        });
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
    // The site did not answer with success, and the chain shows the payment
    // made: the agent is told so, or it would pay again under a new key.
    if (!ok && made) {
      return {
        paid: { amount, currency: 'USDC', payTo: terms.payTo, transaction, delivered: false },
        note: 'The site did not answer with success, but this payment is settled on chain. Do not pay for it again under a new operationKey: repeat this request with the same operationKey, or take it up with the site.',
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
    const signed = await this.authorizer.authorize(wallet, agent, limits, {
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

  /** The agent's own key signs, in the person's wallet, under the agent's Turnkey policy. */
  async sign(wallet: Wallet, agent: WalletAgent, authorization: Authorization) {
    return this.signPayload(wallet, agent, typedDataPayload(authorization));
  }

  private async client() {
    return walletChainClient(this.prisma);
  }

  /** EIP-712 text, signed by the agent's key; Turnkey refuses what the policy does not allow. */
  private async signPayload(wallet: Wallet, agent: WalletAgent, payload: string) {
    if (!agent.apiPublicKey || !agent.apiPrivateKey) throw new Error('The agent has no key');
    const body = signRawPayloadRequest({
      organizationId: wallet.subOrganizationId,
      signWith: wallet.address,
      payload,
    });
    const result = await this.turnkey.submitWithKey(SIGN_RAW_PAYLOAD_PATH, body, {
      publicKey: agent.apiPublicKey,
      privateKey: agent.apiPrivateKey,
    });
    return joinSignature(result.signRawPayloadResult);
  }

  /** Settle this wallet's lapsed payments from the chain, as a payment does before it is recorded. */
  settleLapsed(wallet: Wallet) {
    return this.reservations.reconcile(wallet);
  }

  /** Whether a payment's nonce (USDC or Permit2) is spent, and the block time that says so; null when unread. */
  nonceState(wallet: Pick<Wallet, 'address'>, nonce: string) {
    return this.reservations.spent(wallet as Wallet, nonce);
  }

  /** Whether the chain has used an authorization, and the chain's own time. */
  async authorization(
    from: `0x${string}`,
    nonce: `0x${string}`,
  ): Promise<{ used: boolean; now: Date }> {
    return authorizationState(this.prisma, from, nonce);
  }

  async usdcBalance(address: `0x${string}`): Promise<bigint> {
    return usdcBalanceOf(this.prisma, address);
  }
}

function left(limit: string, spent: string): string {
  const rest = usdc(limit) - parseUnits(spent, 6);
  return formatUnits(rest > 0n ? rest : 0n, 6);
}

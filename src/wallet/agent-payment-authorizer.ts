import { createHash } from 'node:crypto';
import { Logger } from '@nestjs/common';
import type { Wallet, WalletAgent } from '@prisma/client';
import { formatUnits, type PublicClient } from 'viem';
import { Authorization, usdcAddress } from '../adapters/crypto/x402/protocol';
import { boundNonce as termsNonce } from '../mcp/paid-calls';
import { AgentLimits, usdc } from './agent-limits';
import { AgentPaymentReservations } from './agent-payment-reservations';
import { boundNonce } from './payment-binding';
import { PaymentRefused, assertPayee } from './payment-refusal';
import { UptoPlan, planUpto, uptoPayloads } from './upto-pay';
import { WalletAgentsService } from './wallet-agents.service';
import { PaymentTerms, X402ClientError } from './x402-client';

/** What the payments service lends: its chain reads and the agent key's signature. */
export interface AgentPaymentSigner {
  usdcBalance(address: `0x${string}`): Promise<bigint>;
  client(): Promise<PublicClient>;
  sign(wallet: Wallet, agent: WalletAgent, authorization: Authorization): Promise<`0x${string}`>;
  signPayload(wallet: Wallet, agent: WalletAgent, payload: string): Promise<`0x${string}`>;
}

/**
 * From a seller's terms to a signature: every check an agent's payment
 * passes, in the order it passes them, with the payment recorded before the
 * key signs.
 */
export class AgentPaymentAuthorizer {
  constructor(
    private readonly agents: WalletAgentsService,
    private readonly reservations: AgentPaymentReservations,
    private readonly logger: Logger,
    private readonly own: AgentPaymentSigner,
  ) {}

  /**
   * Everything between a seller's terms and a signature: the payee, the
   * agent's limits, the wallet's balance, the record under the per-agent
   * lock, and the signing. The same for a request the wallet makes itself
   * and for a payment it signs for a call the agent makes.
   */
  async authorize(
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
    const balance = await this.own.usdcBalance(wallet.address as `0x${string}`);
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
        plan = await planUpto(await this.own.client(), {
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
    await this.reservations.reconcile(wallet);
    const { payment, replayed } = await this.reservations.reserve(agent, limits, {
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
        signature = await this.own.signPayload(wallet, agent, payloads.payment);
        if (payloads.permit) {
          permitSignature = await this.own.signPayload(wallet, agent, payloads.permit);
        }
      } else {
        signature = await this.own.sign(wallet, agent, authorization);
      }
    } catch (error: any) {
      // A lost signer response or a failed retry cannot rule out another
      // usable signature. Keep the reservation until nonce reconciliation.
      this.logger.warn(`Agent ${agent.agentDid} could not sign: ${error?.message}`);
      throw new PaymentRefused('signing_failed', 'The wallet refused to sign this payment');
    }
    return { amount, authorization, plan, payment, replayed, signature, permitSignature };
  }
}

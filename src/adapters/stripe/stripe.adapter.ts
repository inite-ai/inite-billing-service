import { Injectable, Logger } from '@nestjs/common';
import {
  Connector,
  ConnectorCapabilities,
  RegisterConnector,
  RenewalEvidence,
  WebhookVerifyInput,
} from '../../common/connectors/connector.interface';
import { roundToMinorUnits } from '../../common/money';
import {
  Quote,
  QuoteInput,
  QuoteProvider,
  record,
  refuse,
} from '../../common/connectors/rail-contract';
import { RAILS } from '../../common/connectors/rail';
import {
  CreateIntentInput,
  opensProviderSubscription,
  CreateIntentResult,
  IntentStatusResult,
  PaymentMethod,
  WebhookParseResult,
} from '../../common/interfaces/payment-rail-adapter.interface';
import { PrismaService } from '../../common/services/prisma.service';
import { createHmac } from 'crypto';
import { StripeApi, StripeProviderConfig } from './stripe-api';
import { StripeCheckout } from './stripe-checkout';
import { StripeStatus } from './stripe-status';
import { handleStripeWebhook } from './stripe-webhooks';

/**
 * Stripe payment adapter
 *
 * API: https://docs.stripe.com/api
 * Auth: Bearer token (Secret Key)
 * Checkout: Stripe Checkout Sessions
 * Currencies: 135+ currencies
 * Methods: Cards, wallets (Apple Pay, Google Pay), bank transfers, SEPA, etc.
 *
 * Webhook events: checkout.session.completed, payment_intent.succeeded,
 *   payment_intent.payment_failed, charge.refunded,
 *   customer.subscription.created, customer.subscription.updated,
 *   customer.subscription.deleted
 *
 * The adapter is the rail as the rest of the service calls it; the work is in
 * its parts, built here and sharing its logger. Each part calls Stripe through
 * this class's `stripeRequest`:
 *
 * - `stripe-api`       the provider row, the authenticated request, form encoding
 * - `stripe-checkout`  opening a Checkout Session (payment, subscription)
 * - `stripe-status`    intent, session and subscription state; renewal evidence
 * - `stripe-webhooks`  event and entity of a webhook
 */
@RegisterConnector(RAILS.STRIPE)
@Injectable()
export class StripeAdapter implements Connector {
  private readonly logger = new Logger(StripeAdapter.name);
  private readonly api: StripeApi;
  private readonly checkout: StripeCheckout;
  private readonly status: StripeStatus;

  constructor(private readonly prisma: PrismaService) {
    this.api = new StripeApi(prisma, this.logger);
    this.checkout = new StripeCheckout((...args) => this.stripeRequest(...args));
    this.status = new StripeStatus((...args) => this.stripeRequest(...args), this.logger);
  }

  private async getConfig(): Promise<StripeProviderConfig> {
    return this.api.getConfig();
  }

  rail(): string {
    return RAILS.STRIPE;
  }

  capabilities(): ConnectorCapabilities {
    return {
      supportedModes: ['PAYMENT', 'SUBSCRIPTION'],
      requiresRedirect: true,
      supportsRefund: true,
      supportsCancel: true,
      collects: ['provider_managed'],
    };
  }

  quote(order: QuoteInput, provider: QuoteProvider): Quote {
    if (!record(provider.config).secretKey) return refuse('not_configured');
    return {
      ok: true,
      purpose: order.recurring ? 'open_provider_subscription' : 'one_off',
      strategy: 'provider_managed',
      chargedIn: order.currency.toUpperCase(),
    };
  }

  /** Stripe signs the raw body (t=…,v1=… with a 5-minute tolerance). Delegates
   * to verifyWebhookSignature, which fetches the webhook secret from config. */
  async verifyWebhook({ rawBody, headers }: WebhookVerifyInput): Promise<boolean> {
    const signature = headers['stripe-signature'];
    if (!signature) return false;
    return this.verifyWebhookSignature(rawBody, signature);
  }

  /**
   * Issue a Stripe refund against the paid PaymentIntent. Amount is optional —
   * omitting it refunds the full charge. Returns the refund id and whether it
   * has settled (`succeeded`) or is in flight (`pending`, e.g. some bank rails).
   */
  async refund(input: {
    providerIntentId: string;
    amount?: number;
    currency?: string;
  }): Promise<{ refunded: boolean; providerRefundId?: string }> {
    const body: Record<string, any> = { payment_intent: input.providerIntentId };
    if (input.amount != null) {
      // Stripe amounts are in the smallest currency unit.
      // Without the currency its smallest unit is a guess, a hundredfold one for CLP.
      if (!input.currency) throw new Error('A partial Stripe refund needs its currency');
      body.amount = roundToMinorUnits(input.amount, input.currency);
    }
    const refund = await this.stripeRequest('POST', '/v1/refunds', body);
    return {
      refunded: refund.status === 'succeeded' || refund.status === 'pending',
      providerRefundId: refund.id,
    };
  }

  /**
   * Cancel a Stripe subscription — immediately (default) or at period end.
   * Without this the provider keeps charging after a DB-only "cancel".
   */
  async cancelSubscription(input: {
    providerSubscriptionId: string;
    atPeriodEnd?: boolean;
  }): Promise<{ cancelled: boolean }> {
    if (input.atPeriodEnd) {
      await this.stripeRequest('POST', `/v1/subscriptions/${input.providerSubscriptionId}`, {
        cancel_at_period_end: true,
      });
    } else {
      await this.stripeRequest('DELETE', `/v1/subscriptions/${input.providerSubscriptionId}`);
    }
    return { cancelled: true };
  }

  private async stripeRequest(
    method: string,
    path: string,
    body?: Record<string, any>,
  ): Promise<any> {
    return this.api.stripeRequest(method, path, body);
  }

  async createPaymentIntent(input: CreateIntentInput): Promise<CreateIntentResult> {
    try {
      if (opensProviderSubscription(input)) {
        return this.checkout.createSubscriptionCheckout(input);
      }
      return this.checkout.createPaymentCheckout(input);
    } catch (error: any) {
      this.logger.error(`Error creating Stripe payment intent: ${error.message}`, error.stack);
      throw error;
    }
  }

  async getIntentStatus(providerIntentId: string): Promise<IntentStatusResult> {
    return this.status.getIntentStatus(providerIntentId);
  }

  /** The charge a renewal event names (stripe-status). */
  async readRenewal(input: {
    providerSubscriptionId: string;
    currentPeriodEnd: Date;
    payload: Record<string, any>;
  }): Promise<RenewalEvidence | null> {
    return this.status.readRenewal(input);
  }

  async listMethods(): Promise<PaymentMethod[]> {
    return [
      { id: 'card', type: 'card', name: 'Credit/Debit Card' },
      { id: 'apple_pay', type: 'wallet', name: 'Apple Pay' },
      { id: 'google_pay', type: 'wallet', name: 'Google Pay' },
      { id: 'sepa_debit', type: 'bank_transfer', name: 'SEPA Direct Debit' },
      { id: 'ideal', type: 'bank_transfer', name: 'iDEAL' },
    ];
  }

  /** The billing event and entity of a Stripe webhook (stripe-webhooks). */
  async handleWebhook(rawPayload: any): Promise<WebhookParseResult> {
    return handleStripeWebhook(rawPayload);
  }

  /**
   * Verify Stripe webhook signature
   */
  async verifyWebhookSignature(payload: string | Buffer, signature: string): Promise<boolean> {
    const { webhookSecret } = await this.getConfig();
    if (!webhookSecret) return false;

    const parts = signature.split(',');
    const timestamp = parts.find((p) => p.startsWith('t='))?.split('=')[1];
    const v1Signature = parts.find((p) => p.startsWith('v1='))?.split('=')[1];

    if (!timestamp || !v1Signature) return false;

    // Tolerance: 5 minutes
    const now = Math.floor(Date.now() / 1000);
    if (Math.abs(now - parseInt(timestamp, 10)) > 300) return false;

    const signedPayload = `${timestamp}.${typeof payload === 'string' ? payload : payload.toString('utf8')}`;
    const expected = createHmac('sha256', webhookSecret).update(signedPayload).digest('hex');

    return expected === v1Signature;
  }
}

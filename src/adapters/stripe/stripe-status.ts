import { Logger } from '@nestjs/common';
import { RenewalEvidence } from '../../common/connectors/connector.interface';
import { fromMinorUnits } from '../../common/money';
import { IntentStatusResult } from '../../common/interfaces/payment-rail-adapter.interface';
import { StripeRequest } from './stripe-api';

/**
 * Reading what Stripe holds: the state and amount of a payment intent, a
 * checkout session or a subscription, and the charge a renewal event names.
 */
export class StripeStatus {
  constructor(
    private readonly stripeRequest: StripeRequest,
    private readonly logger: Logger,
  ) {}

  async getIntentStatus(providerIntentId: string): Promise<IntentStatusResult> {
    try {
      // Try as payment intent first
      if (providerIntentId.startsWith('pi_')) {
        const pi = await this.stripeRequest('GET', `/v1/payment_intents/${providerIntentId}`);

        const statusMap: Record<string, IntentStatusResult['status']> = {
          requires_payment_method: 'created',
          requires_confirmation: 'created',
          requires_action: 'opened',
          processing: 'opened',
          succeeded: 'paid',
          canceled: 'failed',
          requires_capture: 'opened',
        };

        return {
          status: statusMap[pi.status] || 'created',
          metadata: { stripe_status: pi.status },
          // Stripe amounts are in the smallest currency unit (cents) — normalize
          // to major units so the processor reconciles against Order.amount.
          amount:
            typeof pi.amount === 'number'
              ? fromMinorUnits(pi.amount, pi.currency).toNumber()
              : undefined,
          currency: pi.currency ? String(pi.currency).toUpperCase() : undefined,
          providerData: {
            id: pi.id,
            amount: pi.amount,
            currency: pi.currency,
            status: pi.status,
          },
        };
      }

      // Try as checkout session
      if (providerIntentId.startsWith('cs_')) {
        const session = await this.stripeRequest(
          'GET',
          `/v1/checkout/sessions/${providerIntentId}`,
        );

        const statusMap: Record<string, IntentStatusResult['status']> = {
          open: 'opened',
          complete: 'paid',
          expired: 'expired',
        };

        return {
          status: statusMap[session.status] || 'created',
          metadata: { stripe_status: session.status },
          // Checkout Session totals are in cents under amount_total.
          amount:
            typeof session.amount_total === 'number'
              ? fromMinorUnits(session.amount_total, session.currency).toNumber()
              : undefined,
          currency: session.currency ? String(session.currency).toUpperCase() : undefined,
          providerData: session,
        };
      }

      // Try as subscription
      if (providerIntentId.startsWith('sub_')) {
        const sub = await this.stripeRequest('GET', `/v1/subscriptions/${providerIntentId}`);

        const statusMap: Record<string, IntentStatusResult['status']> = {
          active: 'paid',
          trialing: 'paid',
          past_due: 'opened',
          canceled: 'failed',
          unpaid: 'failed',
          incomplete: 'opened',
          incomplete_expired: 'expired',
        };

        return {
          status: statusMap[sub.status] || 'created',
          metadata: { stripe_status: sub.status },
          providerData: sub,
        };
      }

      throw new Error(`Unknown Stripe ID format: ${providerIntentId}`);
    } catch (error: any) {
      this.logger.error(`Error fetching Stripe status: ${error.message}`);
      throw error;
    }
  }

  /**
   * The invoice is the charge: one invoice can be named by several events.
   * The subscription's first invoice is its purchase, not a renewal.
   */
  async readRenewal({
    payload,
  }: {
    providerSubscriptionId: string;
    currentPeriodEnd: Date;
    payload: Record<string, any>;
  }): Promise<RenewalEvidence | null> {
    const invoice = payload?.data?.object;
    if (!invoice?.id) throw new Error('Stripe renewal event names no invoice');
    if (invoice.billing_reason === 'subscription_create') return null;
    const period = invoice.lines?.data?.[0]?.period;
    const currency = invoice.currency ? String(invoice.currency).toUpperCase() : undefined;
    return {
      chargeId: String(invoice.id),
      named: true,
      ...(invoice.created ? { chargedAt: new Date(invoice.created * 1000) } : {}),
      ...(currency && typeof invoice.amount_paid === 'number'
        ? { amount: fromMinorUnits(invoice.amount_paid, currency).toString(), currency }
        : {}),
      ...(period?.start ? { periodStart: new Date(period.start * 1000) } : {}),
      ...(period?.end ? { periodEnd: new Date(period.end * 1000) } : {}),
    };
  }
}

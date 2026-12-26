import { roundToMinorUnits } from '../../common/money';
import {
  CreateIntentInput,
  CreateIntentResult,
} from '../../common/interfaces/payment-rail-adapter.interface';
import { StripeRequest } from './stripe-api';

/** Opening a Stripe Checkout Session for an order: a one-time payment or a subscription. */
export class StripeCheckout {
  constructor(private readonly stripeRequest: StripeRequest) {}

  async createPaymentCheckout(input: CreateIntentInput): Promise<CreateIntentResult> {
    // Amount in smallest currency unit (cents for USD)
    const amountInCents = roundToMinorUnits(input.exactAmount ?? input.amount, input.currency);

    const sessionData: Record<string, any> = {
      mode: 'payment',
      'line_items[0][price_data][currency]': input.currency.toLowerCase(),
      'line_items[0][price_data][unit_amount]': amountInCents,
      'line_items[0][price_data][product_data][name]': input.metadata?.productName || 'Order',
      'line_items[0][quantity]': 1,
      'metadata[order_id]': input.orderId,
      payment_intent_data: {
        metadata: { order_id: input.orderId },
      },
    };

    if (input.successUrl) sessionData.success_url = input.successUrl;
    if (input.errorUrl) sessionData.cancel_url = input.errorUrl;
    if (input.metadata?.customerEmail) {
      sessionData.customer_email = input.metadata.customerEmail;
    }

    const session = await this.stripeRequest('POST', '/v1/checkout/sessions', {
      mode: 'payment',
      line_items: [
        {
          price_data: {
            currency: input.currency.toLowerCase(),
            unit_amount: amountInCents,
            product_data: {
              name: input.metadata?.productName || 'Order',
            },
          },
          quantity: 1,
        },
      ],
      metadata: { order_id: input.orderId },
      success_url: input.successUrl || undefined,
      cancel_url: input.errorUrl || undefined,
      customer_email: input.metadata?.customerEmail || undefined,
    });

    return {
      providerIntentId: session.payment_intent || session.id,
      providerCheckoutId: session.id,
      checkoutUrl: session.url,
      expiresAt: session.expires_at ? new Date(session.expires_at * 1000) : undefined,
      metadata: {
        stripe_session_id: session.id,
        stripe_payment_intent: session.payment_intent,
        order_id: input.orderId,
      },
    };
  }

  async createSubscriptionCheckout(input: CreateIntentInput): Promise<CreateIntentResult> {
    const amountInCents = roundToMinorUnits(input.exactAmount ?? input.amount, input.currency);
    const interval = input.metadata?.interval || 'month';

    const session = await this.stripeRequest('POST', '/v1/checkout/sessions', {
      mode: 'subscription',
      line_items: [
        {
          price_data: {
            currency: input.currency.toLowerCase(),
            unit_amount: amountInCents,
            recurring: { interval },
            product_data: {
              name: input.metadata?.productName || 'Subscription',
            },
          },
          quantity: 1,
        },
      ],
      metadata: { order_id: input.orderId },
      success_url: input.successUrl || undefined,
      cancel_url: input.errorUrl || undefined,
      customer_email: input.metadata?.customerEmail || undefined,
      subscription_data: {
        metadata: { order_id: input.orderId },
      },
    });

    return {
      providerIntentId: session.subscription || session.id,
      providerCheckoutId: session.id,
      checkoutUrl: session.url,
      expiresAt: session.expires_at ? new Date(session.expires_at * 1000) : undefined,
      metadata: {
        stripe_session_id: session.id,
        stripe_subscription: session.subscription,
        order_id: input.orderId,
      },
    };
  }
}

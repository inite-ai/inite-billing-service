import { WebhookParseResult } from '../../common/interfaces/payment-rail-adapter.interface';

/*
 * Turning a Stripe event into the billing event and the entity the processor
 * works on. The signature is checked by the adapter before this is called.
 */

/**
 * Handle Stripe webhook
 *
 * Stripe signs webhooks with HMAC-SHA256.
 * rawPayload should contain { body, signature } where signature is the
 * Stripe-Signature header value.
 */
export async function handleStripeWebhook(rawPayload: any): Promise<WebhookParseResult> {
  const event = rawPayload.body || rawPayload;
  const eventType = event.type;
  const obj = event.data?.object;

  if (!eventType || !obj) {
    throw new Error('Invalid Stripe webhook: missing type or data.object');
  }

  // Map Stripe event types to billing events
  const eventMap: Record<string, string> = {
    'checkout.session.completed': 'payment.paid',
    'payment_intent.succeeded': 'payment.paid',
    'payment_intent.payment_failed': 'payment.failed',
    'charge.refunded': 'payment.refunded',
    'customer.subscription.created': 'subscription.created',
    'customer.subscription.updated': 'subscription.updated',
    'customer.subscription.deleted': 'subscription.cancelled',
    'invoice.payment_succeeded': 'subscription.renewed',
    'invoice.payment_failed': 'subscription.renewal_failed',
  };

  // Extract entity ID per event type. For payment events the entity is the
  // PaymentIntent (looked up in our PaymentIntent table). For subscription
  // lifecycle events the entity is the Stripe subscription (sub_xxx), which
  // we anchor to via Subscription.providerSubscriptionId — Stripe creates a
  // new payment_intent per renewal invoice, so picking obj.payment_intent
  // here would always fail the lookup.
  const subEventTypes = new Set([
    'customer.subscription.created',
    'customer.subscription.updated',
    'customer.subscription.deleted',
    'invoice.payment_succeeded',
    'invoice.payment_failed',
  ]);
  let entityId = '';
  if (subEventTypes.has(eventType)) {
    // For invoice.* obj is the invoice with obj.subscription = sub_xxx.
    // For customer.subscription.* obj IS the subscription itself.
    entityId =
      obj.subscription ||
      (typeof obj.id === 'string' && obj.id.startsWith('sub_') ? obj.id : '') ||
      '';
  } else {
    entityId = obj.payment_intent || obj.id || '';
  }

  return {
    webhookId: event.id,
    eventType: eventMap[eventType] || eventType,
    entityId,
    rail: 'STRIPE',
    payload: event,
  };
}

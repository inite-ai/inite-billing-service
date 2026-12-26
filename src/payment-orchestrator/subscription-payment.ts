import type { Fulfilment } from './fulfilment';
import { extractEntitlementKeys } from './fulfilment-rules';
import { calculatePeriodEnd } from './period.util';
import { linkOrderToPeriod } from './subscription-changes';

/**
 * A paid subscription order: the subscription is found or created, its period
 * set, its entitlements granted again and its events emitted.
 */

export async function handleSubscriptionPayment(
  host: Fulfilment,
  order: any,
  tx: any,
  paidBy?: any,
): Promise<void> {
  const price = order.price;
  const now = new Date();
  // A renewal the provider charged carries the period it paid for.
  const periodStart = order.periodEnd ? new Date(order.periodStart ?? now) : now;
  const periodEnd = order.periodEnd
    ? new Date(order.periodEnd)
    : calculatePeriodEnd(now, price.interval || 'month');
  const expiresAt = price.graceDays
    ? new Date(periodEnd.getTime() + price.graceDays * 24 * 60 * 60 * 1000)
    : periodEnd;

  // Resolve provider linkage from the attempt that paid: renewal webhooks look
  // the Subscription up by (rail, providerSubscriptionId). The newest attempt
  // is not it — another may have been opened, or set aside, since.
  const payer =
    paidBy ??
    (await tx.paymentIntent.findFirst({
      where: { orderId: order.id, status: 'paid' },
      orderBy: { updatedAt: 'desc' },
    }));
  const providerLinkage = host.extractProviderSubscriptionLinkage(payer);

  // Find or create subscription
  let subscription = order.subscriptionId
    ? await tx.subscription.findUnique({ where: { id: order.subscriptionId } })
    : await tx.subscription.findFirst({
        where: {
          userId: order.userId,
          priceId: price.id,
          status: { in: ['trialing', 'active', 'past_due'] },
        },
      });

  const isRenewal = !!subscription;
  // A no-card trial (startTrial) has no rail; its first payment is the
  // plan's first payment.
  const wasUnpaidTrial = subscription?.status === 'trialing' && !subscription?.rail;

  if (subscription) {
    // Update existing subscription. Only overwrite provider linkage if it
    // was missing (e.g. older record predating this fix).
    await tx.subscription.update({
      where: { id: subscription.id },
      data: {
        status: 'active',
        currentPeriodStart: periodStart,
        currentPeriodEnd: periodEnd,
        ...(order.periodEnd ? {} : { billingAnchor: now }),
        cancelAtPeriodEnd: false,
        updatedAt: now,
        ...(subscription.providerSubscriptionId
          ? {}
          : { providerSubscriptionId: providerLinkage.providerSubscriptionId }),
        ...(subscription.rail ? {} : { rail: providerLinkage.rail }),
      },
    });
    subscription = await tx.subscription.findUnique({
      where: { id: subscription.id },
    });
  } else {
    // Create new subscription
    subscription = await tx.subscription.create({
      data: {
        userId: order.userId,
        priceId: price.id,
        status: price.trialDays && price.trialDays > 0 ? 'trialing' : 'active',
        currentPeriodStart: periodStart,
        currentPeriodEnd: periodEnd,
        billingAnchor: periodStart,
        cancelAtPeriodEnd: false,
        providerSubscriptionId: providerLinkage.providerSubscriptionId,
        rail: providerLinkage.rail,
      },
    });
  }

  await linkOrderToPeriod(tx, order, subscription.id, periodStart, periodEnd);

  // Track funnel event for subscription
  const product = order.price.product;
  host.funnel.track({
    userId: order.userId,
    eventType: isRenewal ? 'subscription_renewed' : 'subscription_created',
    stage: 'retention',
    orderId: order.id,
    productId: product?.id,
    serviceId: product?.serviceId ?? undefined,
    amount: Number(order.amount),
    currency: order.currency,
    properties: { subscriptionId: subscription?.id },
  });

  // Grant/update entitlements
  const entitlementKeys = extractEntitlementKeys(product);

  for (const key of entitlementKeys) {
    // Revoke old entitlements
    await tx.entitlement.updateMany({
      where: {
        userId: order.userId,
        key,
        source: 'subscription',
        status: 'active',
      },
      data: {
        status: 'revoked',
        updatedAt: new Date(),
      },
    });

    // Create new entitlement
    await tx.entitlement.create({
      data: {
        userId: order.userId,
        key,
        status: 'active',
        source: 'subscription',
        startsAt: now,
        expiresAt,
        value: {
          subscription_id: subscription.id,
          product_code: product.code,
          service_id: product.serviceId ?? null,
        },
      },
    });

    await host.outbox.emit(
      'billing.entitlement.granted',
      {
        user_id: order.userId,
        key,
        source: 'subscription',
        subscription_id: subscription.id,
        expires_at: expiresAt.toISOString(),
      },
      { serviceId: product.serviceId ?? null, tx: tx },
    );
  }

  // The first payment of a plan is its own event: `updated` fires on every
  // renewal too, and a service could not tell a new customer from a
  // returning period. `updated` still fires, for services that read it.
  if (!isRenewal || wasUnpaidTrial) {
    await host.outbox.emit(
      'billing.subscription.created',
      {
        subscription_id: subscription.id,
        user_id: order.userId,
        status: subscription.status,
        price_code: price.code,
        rail: subscription.rail ?? null,
        current_period_end: periodEnd.toISOString(),
        order_id: order.id,
      },
      { serviceId: product.serviceId ?? null, tx: tx },
    );
  }

  await host.outbox.emit(
    'billing.subscription.updated',
    {
      subscription_id: subscription.id,
      user_id: order.userId,
      status: subscription.status,
      current_period_end: periodEnd.toISOString(),
    },
    { serviceId: product.serviceId ?? null, tx: tx },
  );
}

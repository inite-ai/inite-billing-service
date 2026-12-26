import type { Fulfilment } from './fulfilment';
import { paidAgainAfter, subscriptionOfOrder } from './subscription-links';

/**
 * How a subscription's access ends or shrinks: its entitlements revoked, the
 * subscription ended, and what a refunded order does to the period it paid for.
 */

/**
 * Revoke all active entitlements that were granted by a specific subscription.
 * Used by the expirer cron and provider-cancellation handler.
 */
export async function revokeSubscriptionEntitlements(
  host: Fulfilment,
  subscriptionId: string,
  tx: any,
): Promise<void> {
  const serviceId = await serviceIdForSubscription(subscriptionId, tx);
  const entitlements = await tx.entitlement.findMany({
    where: {
      source: 'subscription',
      status: 'active',
    },
  });
  const matching = entitlements.filter((e: any) => {
    const v = e.value as any;
    return v && v.subscription_id === subscriptionId;
  });
  if (matching.length === 0) return;
  await tx.entitlement.updateMany({
    where: { id: { in: matching.map((e: any) => e.id) } },
    data: { status: 'revoked', updatedAt: new Date() },
  });
  for (const e of matching) {
    await host.outbox.emit(
      'billing.entitlement.revoked',
      {
        user_id: e.userId,
        key: e.key,
        source: 'subscription',
        subscription_id: subscriptionId,
      },
      { serviceId, tx },
    );
  }
}

/**
 * Mark a subscription as ended (period over, no more renewals coming) and
 * revoke its entitlements. Called by the expirer cron.
 */
export async function endSubscription(
  host: Fulfilment,
  subscriptionId: string,
  reason: 'promo_expired' | 'cancelled_at_period_end' | 'grace_period_exhausted',
  tx?: any,
): Promise<void> {
  const run = async (txInner: any) => {
    const sub = await txInner.subscription.findUnique({ where: { id: subscriptionId } });
    if (!sub || sub.status === 'ended') return;
    const newStatus = reason === 'cancelled_at_period_end' ? 'canceled' : 'ended';
    await txInner.subscription.update({
      where: { id: subscriptionId },
      data: { status: newStatus, updatedAt: new Date() },
    });
    await host.revokeSubscriptionEntitlements(subscriptionId, txInner);
    await host.outbox.emit(
      'billing.subscription.ended',
      {
        subscription_id: subscriptionId,
        user_id: sub.userId,
        status: newStatus,
        reason,
      },
      { serviceId: await serviceIdForSubscription(subscriptionId, txInner), tx: txInner },
    );
  };
  return tx ? run(tx) : host.prisma.$transaction(run);
}

/**
 * Which consumer an event about this subscription belongs to.
 *
 * Outbox deliveries are addressed by service now, and the subscription
 * lifecycle paths only carry an id — so the owner is read back through
 * price → product. Returns null when the chain is incomplete, and a null
 * owner is delivered to nobody rather than to everybody.
 */
export async function serviceIdForSubscription(
  subscriptionId: string,
  tx: any,
): Promise<string | null> {
  const sub = await tx.subscription.findUnique({
    where: { id: subscriptionId },
    include: { price: { include: { product: true } } },
  });
  return sub?.price?.product?.serviceId ?? null;
}

/**
 * What a full refund does to the subscription the order paid for: refunding
 * a period that is over changes no access, a period paid ahead is taken
 * back and nothing else, and the running period ends it.
 *
 * The order names its subscription and its period. One paid before orders
 * did is an earlier period once the subscription was paid for again: refunding
 * an old month used to end today's subscription. Only a live subscription is
 * touched (subscription-links.ts).
 */
export async function endSubscriptionForRefundedOrder(
  host: Fulfilment,
  order: any,
  tx: any,
): Promise<void> {
  const subscription = await subscriptionOfOrder(tx, order);
  if (!subscription || !['trialing', 'active', 'past_due'].includes(subscription.status)) return;
  if (!order.periodEnd && (await paidAgainAfter(tx, subscription, order))) {
    host.logger.log(`Order ${order.id} was refunded for an earlier period: access unchanged`);
    return;
  }

  const now = new Date();
  if (order.periodEnd && new Date(order.periodEnd) <= now && subscription.currentPeriodEnd > now) {
    host.logger.log(`Order ${order.id} was refunded for a period that is over: access unchanged`);
    return;
  }
  if (
    order.periodStart &&
    new Date(order.periodStart) > now &&
    new Date(subscription.currentPeriodStart).getTime() === new Date(order.periodStart).getTime()
  ) {
    await takeBackPrepaidPeriod(host, subscription, order, tx);
    return;
  }

  if (order.periodEnd && (await startPrepaidNow(host, subscription, order, tx))) return;

  await tx.subscription.update({
    where: { id: subscription.id },
    data: { status: 'ended', updatedAt: new Date() },
  });
  await host.revokeSubscriptionEntitlements(subscription.id, tx);
  await host.outbox.emit(
    'billing.subscription.ended',
    {
      subscription_id: subscription.id,
      user_id: order.userId,
      status: 'ended',
      reason: 'payment_refunded',
      order_id: order.id,
    },
    { serviceId: order.price?.product?.serviceId ?? null, tx },
  );

  host.logger.log(`Ended subscription ${subscription.id}: order ${order.id} was refunded`);
}

/**
 * The running period was refunded and the next ones are paid: what was paid
 * stays bought. It begins now instead of when the refunded period would have
 * ended, for its full length. False when nothing is paid ahead.
 */
export async function startPrepaidNow(
  host: Fulfilment,
  subscription: any,
  order: any,
  tx: any,
): Promise<boolean> {
  const ahead = await tx.order.findMany({
    where: {
      subscriptionId: subscription.id,
      status: 'paid',
      id: { not: order.id },
      periodStart: { gte: order.periodEnd },
      periodEnd: { gt: new Date() },
    },
    orderBy: { periodStart: 'asc' },
  });
  if (ahead.length === 0) return false;
  const now = new Date();
  const earlier = new Date(ahead[0].periodStart).getTime() - now.getTime();
  const back = (date: Date) => new Date(new Date(date).getTime() - earlier);
  for (const paid of ahead) {
    await tx.order.update({
      where: { id: paid.id },
      data: { periodStart: back(paid.periodStart), periodEnd: back(paid.periodEnd) },
    });
  }
  const last = ahead[ahead.length - 1];
  const end = back(last.periodEnd);
  // A renewal opened for the end that just moved is for a date nobody has now.
  if (subscription.renewalOrderId) {
    await tx.order.updateMany({
      where: { id: subscription.renewalOrderId, status: 'created' },
      data: { status: 'expired' },
    });
  }
  await tx.subscription.update({
    where: { id: subscription.id },
    data: {
      currentPeriodStart: back(last.periodStart),
      currentPeriodEnd: end,
      billingAnchor: now,
      renewalOrderId: null,
      updatedAt: now,
    },
  });
  const price = await tx.price.findUnique({ where: { id: subscription.priceId } });
  await tx.entitlement.updateMany({
    where: {
      userId: subscription.userId,
      source: 'subscription',
      status: 'active',
      value: { path: ['subscription_id'], equals: subscription.id },
    },
    data: {
      expiresAt: new Date(end.getTime() + (price?.graceDays || 0) * 86_400_000),
      updatedAt: now,
    },
  });
  host.logger.log(
    `Order ${order.id} was refunded: what subscription ${subscription.id} paid ahead starts now, until ${end.toISOString()}`,
  );
  return true;
}

export async function takeBackPrepaidPeriod(
  host: Fulfilment,
  subscription: any,
  order: any,
  tx: any,
): Promise<void> {
  const before = await tx.order.findFirst({
    where: { subscriptionId: subscription.id, periodEnd: order.periodStart, status: 'paid' },
    include: { price: true },
  });
  const periodEnd = new Date(order.periodStart);
  const grace = ((before?.price ?? order.price)?.graceDays || 0) * 86_400_000;
  await tx.subscription.update({
    where: { id: subscription.id },
    data: {
      currentPeriodStart: before?.periodStart ?? subscription.createdAt,
      currentPeriodEnd: periodEnd,
      cancelAtPeriodEnd: true,
      updatedAt: new Date(),
    },
  });
  await tx.entitlement.updateMany({
    where: {
      userId: subscription.userId,
      source: 'subscription',
      status: 'active',
      value: { path: ['subscription_id'], equals: subscription.id },
    },
    data: { expiresAt: new Date(periodEnd.getTime() + grace), updatedAt: new Date() },
  });
  host.logger.log(
    `Order ${order.id} was refunded: subscription ${subscription.id} ends ${periodEnd.toISOString()}`,
  );
}

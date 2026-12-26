import { Prisma } from '@prisma/client';
import { Connector, RenewalEvidence } from '../common/connectors/connector.interface';
import { subscriptionCompanyId } from '../credits/credit-company';
import { FULFILMENT_TX_OPTIONS, type Fulfilment } from './fulfilment';
import { noteForOperator } from '../common/operator-items';
import { calculatePeriodEnd } from './period.util';
import { serviceIdForSubscription } from './subscription-ending';
import { bookedFor, chargeNamed } from './subscription-links';

/**
 * Subscription lifecycle events the rails actually emit.
 *
 * Only the first three used to be routed here; every other one fell through to
 * the payment-intent path, where the lookup is by charge id and the event
 * carries a *subscription* id. It matched nothing, was marked failed, retried,
 * and abandoned — so an Apple or Google subscription that expired or went on
 * hold never ended on our side, and the customer kept access the store had
 * already stopped billing for.
 */
export const SUBSCRIPTION_EVENT_TYPES = [
  'subscription.renewed',
  'subscription.renewal_failed',
  'subscription.cancelled',
  'subscription.expired',
  'subscription.on_hold',
  'subscription.grace_period',
  'subscription.recovered',
  'subscription.restarted',
  'subscription.created',
  'subscription.updated',
] as const;

/** How close to the end of a period its renewal is charged, with room to spare. */
const NOT_MOVED_MS = 3 * 86_400_000;

/** The provider took money for another period. */
const RENEWAL_EVENTS: ReadonlySet<string> = new Set([
  'subscription.renewed',
  'subscription.recovered',
  'subscription.restarted',
]);

export type SubscriptionEventType = (typeof SUBSCRIPTION_EVENT_TYPES)[number];

export function isSubscriptionEvent(eventType: string): eventType is SubscriptionEventType {
  return (SUBSCRIPTION_EVENT_TYPES as readonly string[]).includes(eventType);
}

/**
 * Handle a subscription lifecycle event delivered via provider webhook —
 * renewal, renewal failure, or cancellation.
 *
 * Identifies the Subscription by (rail, providerSubscriptionId). For
 * renewals, synthesises an Order + PaymentIntent + Invoice so the existing
 * fulfilment path (handleSubscriptionPayment) advances the period and
 * regrants entitlements/credits — no parallel codepath to keep in sync.
 */
export async function handleSubscriptionEvent(
  host: Fulfilment,
  rail: string,
  eventType: SubscriptionEventType,
  providerSubscriptionId: string,
  providerData: Record<string, any>,
): Promise<void> {
  const evidence = await renewalEvidence(
    host,
    rail,
    eventType,
    providerSubscriptionId,
    providerData,
  );
  if (evidence === null) {
    host.logger.log(`${eventType} for ${rail} ${providerSubscriptionId} is not a renewal`);
    return;
  }
  return host.prisma.$transaction(async (tx) => {
    // Locked before it is read: a poll and a webhook for one renewal take turns.
    await tx.$queryRaw(
      Prisma.sql`SELECT id FROM billing.subscriptions WHERE rail = ${rail} AND provider_subscription_id = ${providerSubscriptionId} ORDER BY id FOR UPDATE`,
    );
    const subscription = await tx.subscription.findFirst({
      where: { rail, providerSubscriptionId },
      include: { price: { include: { product: true } } },
    });

    if (!subscription) {
      host.logger.warn(
        `Subscription event ${eventType} for unknown sub: rail=${rail} id=${providerSubscriptionId}`,
      );
      return;
    }

    switch (eventType) {
      case 'subscription.renewed':
      // Google Play's word for "the hold ended and billing resumed"; Apple's
      // for "the customer re-subscribed within the same period". Both mean
      // the provider is charging again, which is a renewal to us.
      case 'subscription.recovered':
      case 'subscription.restarted':
        await advanceSubscriptionPeriod(host, subscription, evidence!, eventType, providerData, tx);
        break;

      case 'subscription.renewal_failed':
      // `on_hold` and `grace_period` are the store's dunning states: the
      // customer's payment method failed and they have not fixed it yet.
      // That is what `past_due` means here, and the grace window is the
      // expirer's job from there.
      case 'subscription.on_hold':
      case 'subscription.grace_period':
        await markSubscriptionPastDue(host, subscription, providerData, tx);
        break;

      case 'subscription.cancelled':
        await handleProviderCancellation(host, subscription, tx);
        break;

      // The store has stopped billing and the period is over. Anything else
      // would leave the customer holding entitlements nobody is paying for.
      case 'subscription.expired':
        await host.endSubscription(subscription.id, 'grace_period_exhausted', tx);
        break;

      // `created` is the subscription we just made ourselves from the
      // purchase, and `updated` carries provider-side plan changes we do not
      // model. Both are acknowledged rather than acted on — but they are
      // acknowledged *here*, not sent down the payment-intent path where
      // they matched nothing and were retried until they were abandoned.
      case 'subscription.created':
      case 'subscription.updated':
        host.logger.log(
          `Subscription ${eventType} for ${subscription.id} (${rail}) — no action needed`,
        );
        break;
    }
  }, FULFILMENT_TX_OPTIONS);
}

/**
 * Which charge a renewal event is about: from the adapter where the rail has
 * one to ask, else from the charge id in the payload. Undefined for events
 * that are not renewals, null when the adapter says this one is not.
 *
 * There is no fallback to our own period. It was the period being renewed,
 * so a poll that had already renewed it gave the late webhook of the same
 * charge a fresh key, and a second renewal.
 */
export async function renewalEvidence(
  host: Fulfilment,
  rail: string,
  eventType: SubscriptionEventType,
  providerSubscriptionId: string,
  payload: Record<string, any>,
): Promise<RenewalEvidence | null | undefined> {
  if (!RENEWAL_EVENTS.has(eventType)) return undefined;
  const subscription = await host.prisma.subscription.findFirst({
    where: { rail, providerSubscriptionId },
    select: { currentPeriodEnd: true },
  });
  if (!subscription) return undefined;

  let connector: Connector | null = null;
  try {
    connector = host.getAdapter(rail) as Connector;
  } catch {
    connector = null;
  }
  if (connector?.readRenewal) {
    return connector.readRenewal({
      providerSubscriptionId,
      currentPeriodEnd: subscription.currentPeriodEnd,
      payload,
    });
  }
  const chargeId = payload?.id || payload?.charge || payload?.payment_intent;
  if (!chargeId) {
    throw new Error(`${rail} renewal of ${providerSubscriptionId} names no charge`);
  }
  return { chargeId: String(chargeId) };
}

/**
 * Renewal — synthesise paid Order + PaymentIntent and run handleOrderPaid
 * so the existing period-advance / entitlement-regrant / credits / outbox
 * logic fires unchanged. One charge is booked once, for what was charged and
 * the period it paid for. The unique (provider_intent_id, rail) is the
 * backstop behind the guards below.
 */
export async function advanceSubscriptionPeriod(
  host: Fulfilment,
  subscription: any,
  evidence: RenewalEvidence,
  eventType: SubscriptionEventType,
  providerData: Record<string, any>,
  tx: any,
): Promise<void> {
  const price = subscription.price;
  const ids = [evidence.chargeId, ...(evidence.aliases ?? [])];
  const existing =
    (await tx.paymentIntent.findFirst({
      where: { rail: subscription.rail, providerIntentId: { in: ids } },
      select: { id: true },
    })) ?? (await chargeNamed(tx, subscription, ids));
  if (existing) {
    host.logger.warn(
      `Renewal ${evidence.chargeId} already applied for subscription ${subscription.id}; skipping (idempotent)`,
    );
    return;
  }

  const interval = price.interval || 'month';
  const heldEnd = new Date(subscription.currentPeriodEnd);
  if (evidence.periodEnd) {
    // A period we already hold is not a second renewal of it: this is also
    // what recognises one the code before this booked under its own key.
    const half = (calculatePeriodEnd(heldEnd, interval).getTime() - heldEnd.getTime()) / 2;
    const ahead = evidence.periodEnd.getTime() - heldEnd.getTime();
    if (ahead <= half) {
      // Named, it is a charge all the same, and it is in the books or goes in.
      if (evidence.named && eventType === 'subscription.renewed') {
        const chargedAt = evidence.chargedAt ?? new Date();
        const booked = await bookedFor(tx, subscription, chargedAt, half);
        if (booked) {
          const row = await tx.order.findUnique({ where: { id: booked } });
          await tx.order.update({
            where: { id: booked },
            data: { metadata: { ...(row.metadata ?? {}), provider_charge_aliases: ids } },
          });
        } else if (
          Math.abs(evidence.periodEnd.getTime() - chargedAt.getTime()) <=
          Math.min(half / 2, NOT_MOVED_MS)
        ) {
          // Charged at the end of a period, and the provider's own date still
          // is that end: it has not moved it yet. A webhook is not retried,
          // so this one stops here. With the charge's date, the poll books the
          // renewal when the provider moves its date. Without it, this may as
          // well be an old charge: a person compares it with the provider.
          if (!evidence.chargedAt) {
            await noteForOperator(tx, {
              kind: 'charge_not_placed',
              key: `${subscription.rail}:${ids[ids.length - 1]}`,
              subscriptionId: subscription.id,
              detail: {
                charge: ids[ids.length - 1],
                rail: subscription.rail,
                amount: evidence.amount ?? null,
                currency: evidence.currency ?? null,
                providerPeriodEnd: evidence.periodEnd.toISOString(),
                reason: 'no_charge_date',
              },
            });
          }
          host.logger.warn(
            `${subscription.rail} has not moved the date of ${subscription.id} for charge ${evidence.chargeId} yet`,
          );
        } else if (evidence.periodEnd.getTime() > chargedAt.getTime() + half) {
          await recordCharge(host, subscription, evidence, ids, providerData, tx);
        } else {
          // Too late to tell whether it is in the books under another key or
          // in none: a person compares it with the provider.
          await noteForOperator(tx, {
            kind: 'charge_not_placed',
            key: `${subscription.rail}:${ids[ids.length - 1]}`,
            subscriptionId: subscription.id,
            detail: {
              charge: ids[ids.length - 1],
              rail: subscription.rail,
              amount: evidence.amount ?? null,
              currency: evidence.currency ?? null,
              providerPeriodEnd: evidence.periodEnd.toISOString(),
            },
          });
          host.logger.error(
            `Charge ${ids[ids.length - 1]} of subscription ${subscription.id} could not be placed; left for an operator`,
          );
        }
      }
      await confirmHeldPeriod(subscription, ahead > 0 ? evidence.periodEnd : heldEnd, tx);
      return;
    }
  }

  const now = new Date();
  let periodStart = heldEnd;
  let periodEnd =
    evidence.periodEnd ?? calculatePeriodEnd(heldEnd, interval, subscription.billingAnchor);
  if (evidence.periodEnd && evidence.periodStart && evidence.periodStart < evidence.periodEnd) {
    periodStart = evidence.periodStart;
  } else if (!evidence.periodEnd && periodEnd <= now) {
    // The old period ended so long ago that continuing it buys nothing.
    periodStart = now;
    periodEnd = calculatePeriodEnd(now, interval);
  }

  const amount = evidence.amount ?? price.amount;
  const currency = evidence.amount && evidence.currency ? evidence.currency : price.currency;
  if (String(currency) !== String(price.currency) || Number(amount) !== Number(price.amount)) {
    host.logger.warn(
      `Renewal ${evidence.chargeId} of subscription ${subscription.id} was charged ${amount} ${currency}; its price is ${price.amount} ${price.currency}`,
    );
  }

  const companyId = await subscriptionCompanyId(tx, subscription);
  const order = await tx.order.create({
    data: {
      userId: subscription.userId,
      priceId: price.id,
      externalId: `renewal_${evidence.chargeId}`,
      status: 'paid',
      mode: 'SUBSCRIPTION',
      amount,
      currency,
      subscriptionId: subscription.id,
      periodStart,
      periodEnd,
      metadata: {
        renewal: true,
        subscription_id: subscription.id,
        provider_charge_id: evidence.chargeId,
        ...(evidence.aliases?.length ? { provider_charge_aliases: evidence.aliases } : {}),
        ...(companyId ? { company_id: companyId } : {}),
      },
    },
  });

  const charge = await tx.paymentIntent.create({
    data: {
      orderId: order.id,
      rail: subscription.rail,
      status: 'paid',
      providerIntentId: evidence.chargeId,
      amount,
      currency,
      snapshot: providerData,
    },
  });

  // Reuse existing fulfilment — creates invoice, advances period, grants
  // entitlements, resets credits, emits outbox events.
  await host.handleOrderPaid(order.id, tx, charge);
}

/**
 * Book a charge whose period is already held and has no order of its own: a
 * subscription whose clock an earlier version moved twice is charged for a
 * period it was given before. The money goes in the books; the period, the
 * credits and the entitlements were granted already and are not granted again.
 */
export async function recordCharge(
  host: Fulfilment,
  subscription: any,
  evidence: RenewalEvidence,
  ids: string[],
  providerData: Record<string, any>,
  tx: any,
): Promise<void> {
  const price = subscription.price;
  const amount = evidence.amount ?? price.amount;
  const currency = evidence.amount && evidence.currency ? evidence.currency : price.currency;
  const order = await tx.order.create({
    data: {
      userId: subscription.userId,
      priceId: price.id,
      externalId: `renewal_${evidence.chargeId}`,
      status: 'paid',
      mode: 'SUBSCRIPTION',
      amount,
      currency,
      subscriptionId: subscription.id,
      periodStart: evidence.periodStart ?? null,
      periodEnd: evidence.periodEnd ?? null,
      metadata: {
        renewal: true,
        recorded_only: true,
        subscription_id: subscription.id,
        provider_charge_id: evidence.chargeId,
        provider_charge_aliases: ids,
      },
    },
  });
  await tx.paymentIntent.create({
    data: {
      orderId: order.id,
      rail: subscription.rail,
      status: 'paid',
      providerIntentId: evidence.chargeId,
      amount,
      currency,
      snapshot: providerData,
    },
  });
  await tx.invoice.create({ data: { orderId: order.id, status: 'paid', amount, currency } });
  await host.outbox.emit(
    'billing.payment.succeeded',
    { order_id: order.id, user_id: order.userId, amount: String(amount), currency },
    { serviceId: price.product?.serviceId ?? null, tx },
  );
  host.logger.warn(
    `Charge ${evidence.chargeId} of subscription ${subscription.id} recorded for a period already held`,
  );
}

/**
 * The provider's period is the one already held, give or take its own date:
 * take the date, and a subscription marked past due while it was paid up
 * stops being so. No money moved, so no order.
 */
export async function confirmHeldPeriod(
  subscription: any,
  periodEnd: Date,
  tx: any,
): Promise<void> {
  const moved = periodEnd.getTime() !== new Date(subscription.currentPeriodEnd).getTime();
  const revived = subscription.status === 'past_due' && periodEnd > new Date();
  if (!moved && !revived) return;
  await tx.subscription.update({
    where: { id: subscription.id },
    data: {
      currentPeriodEnd: periodEnd,
      ...(revived ? { status: 'active' } : {}),
      updatedAt: new Date(),
    },
  });
  if (moved) {
    const grace = (subscription.price?.graceDays || 0) * 86_400_000;
    await tx.entitlement.updateMany({
      where: {
        userId: subscription.userId,
        source: 'subscription',
        status: 'active',
        value: { path: ['subscription_id'], equals: subscription.id },
      },
      data: { expiresAt: new Date(periodEnd.getTime() + grace), updatedAt: new Date() },
    });
  }
}

export async function markSubscriptionPastDue(
  host: Fulfilment,
  subscription: any,
  providerData: Record<string, any>,
  tx: any,
): Promise<void> {
  if (subscription.status === 'past_due') return;
  await tx.subscription.update({
    where: { id: subscription.id },
    data: { status: 'past_due', updatedAt: new Date() },
  });
  await host.outbox.emit(
    'billing.subscription.payment_failed',
    {
      subscription_id: subscription.id,
      user_id: subscription.userId,
      current_period_end: subscription.currentPeriodEnd.toISOString(),
      provider_error: providerData?.errorMessage || providerData?.failure_message || null,
    },
    { serviceId: await serviceIdForSubscription(subscription.id, tx), tx: tx },
  );
}

export async function handleProviderCancellation(
  host: Fulfilment,
  subscription: any,
  tx: any,
): Promise<void> {
  if (subscription.status === 'canceled' || subscription.status === 'ended') return;
  // Honor cancelAtPeriodEnd UX: keep access until currentPeriodEnd, then
  // the expirer cron flips it to 'canceled' + revokes. If period already
  // passed we cancel immediately.
  const periodPassed = subscription.currentPeriodEnd <= new Date();
  if (periodPassed) {
    await tx.subscription.update({
      where: { id: subscription.id },
      data: { status: 'canceled', cancelAtPeriodEnd: true, updatedAt: new Date() },
    });
    await host.revokeSubscriptionEntitlements(subscription.id, tx);
  } else {
    await tx.subscription.update({
      where: { id: subscription.id },
      data: { cancelAtPeriodEnd: true, updatedAt: new Date() },
    });
  }
  await host.outbox.emit(
    'billing.subscription.cancelled',
    {
      subscription_id: subscription.id,
      user_id: subscription.userId,
      cancel_at_period_end: !periodPassed,
    },
    { serviceId: await serviceIdForSubscription(subscription.id, tx), tx: tx },
  );
}

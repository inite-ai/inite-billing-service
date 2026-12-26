import { Prisma } from '@prisma/client';
import { checkItem, itemKey, itemTemplate } from '../catalog/item-entitlements';
import { holdCommitmentForOrder, voidCommitmentForOrder } from '../commitments/commitment-hold';
import { isWalletTopupProduct } from '../common/topup-product';
import { changeDeps, type Fulfilment } from './fulfilment';
import { extractEntitlementKeys } from './fulfilment-rules';
import { handleCreditsGrant, handleCreditsRefund } from './order-credits';
import { voidAffiliateCommissions } from './order-commissions';
import { orderAccessEndsAt } from './period.util';
import {
  applyPlanChangePayment,
  applyRenewalPayment,
  subscriptionOrderKind,
} from './subscription-changes';
import { endSubscriptionForRefundedOrder } from './subscription-ending';
import { handleSubscriptionPayment } from './subscription-payment';

/**
 * What an order's end state does: paid (invoice, then what was bought, in the
 * payment's transaction), refunded (everything it granted is taken back) and
 * failed or expired (what it reserved is given back).
 */

/** `paidBy` is the attempt whose money this is: the rail and its links come from it. */
export async function handleOrderPaid(
  host: Fulfilment,
  orderId: string,
  tx: any,
  paidBy?: any,
): Promise<void> {
  const order = await tx.order.findUnique({
    where: { id: orderId },
    include: { price: { include: { product: true } } },
  });

  if (!order) return;

  // Create invoice
  await tx.invoice.create({
    data: {
      orderId: order.id,
      status: 'paid',
      amount: order.amount,
      currency: order.currency,
    },
  });

  // A renewal or a plan change billing opened is a one-off payment to the
  // rail but a subscription to us (subscription-changes.ts).
  const subscriptionKind = subscriptionOrderKind(order);
  if (subscriptionKind?.kind === 'renewal') {
    await applyRenewalPayment(changeDeps(host), tx, order, subscriptionKind.meta, paidBy);
  } else if (subscriptionKind?.kind === 'plan_change') {
    await applyPlanChangePayment(changeDeps(host), tx, order, subscriptionKind.meta);
  } else if (order.mode === 'PAYMENT') {
    // Grant entitlements for one-time payment
    await grantEntitlementsForOrder(host, order, tx);
  } else if (order.mode === 'SUBSCRIPTION') {
    // Handle subscription creation/update
    await handleSubscriptionPayment(host, order, tx, paidBy);
  }

  // A stake: the money is now held against its promise, in this same
  // transaction (docs/commitments.md). A deposit is not a sale, so it earns
  // no affiliate commission.
  const isStake = await holdCommitmentForOrder(order, tx, {
    outbox: host.outbox,
    credits: host.credits,
  });

  // Handle affiliate commission (only for first payment). A wallet top-up
  // is paid back out in USDC, a dollar for a dollar: like a stake it is
  // not a sale, and it neither earns a commission nor uses up the
  // referral's first order.
  if (!isStake && !isWalletTopupProduct(order.price?.product)) {
    await host.handleAffiliateCommission(order, tx);
  }

  // Grant credits if product defines them
  await handleCreditsGrant(host, order, tx);

  // Emit event
  await host.outbox.emit(
    'billing.payment.succeeded',
    {
      order_id: order.id,
      user_id: order.userId,
      amount: order.amount.toString(),
      currency: order.currency,
    },
    { serviceId: order.price?.product?.serviceId ?? null, tx: tx },
  );
}

export async function handleOrderRefunded(
  host: Fulfilment,
  orderId: string,
  tx: any,
): Promise<void> {
  const order = await tx.order.findUnique({
    where: { id: orderId },
  });

  if (!order) return;

  // Update invoice
  await tx.invoice.updateMany({
    where: { orderId: order.id },
    data: { status: 'refunded' },
  });

  // Void affiliate commissions for this order (C4)
  await voidAffiliateCommissions(host, order.id, tx);

  // Refund credits if they were granted for this order
  await handleCreditsRefund(host, order, tx);

  // A refunded subscription payment used to leave the subscription running
  // and its entitlements active: only `source: 'order'` entitlements were
  // revoked below, and subscription access is granted with
  // `source: 'subscription'`. The customer kept the product after getting
  // their money back, and the next period would have billed them again.
  // A refunded renewal ends the period it paid for the same way. A refunded
  // upgrade difference does not undo the upgrade: that is an admin's call.
  if (order.mode === 'SUBSCRIPTION' || subscriptionOrderKind(order)?.kind === 'renewal') {
    await endSubscriptionForRefundedOrder(host, order, tx);
  }

  // Revoke entitlements scoped to this order only (H7)
  const activeEntitlements = await tx.entitlement.findMany({
    where: {
      userId: order.userId,
      source: 'order',
      status: 'active',
    },
  });
  const orderEntitlementIds = activeEntitlements
    .filter((e: any) => {
      const value = e.value as any;
      return value && value.order_id === order.id;
    })
    .map((e: any) => e.id);

  if (orderEntitlementIds.length > 0) {
    await tx.entitlement.updateMany({
      where: { id: { in: orderEntitlementIds } },
      data: {
        status: 'revoked',
        updatedAt: new Date(),
      },
    });
  }

  // Emit event
  await host.outbox.emit(
    'billing.payment.refunded',
    {
      order_id: order.id,
      user_id: order.userId,
    },
    { serviceId: order.price?.product?.serviceId ?? null, tx: tx },
  );

  await host.outbox.emit(
    'billing.entitlement.revoked',
    {
      user_id: order.userId,
      source: 'order',
      order_id: order.id,
    },
    { serviceId: order.price?.product?.serviceId ?? null, tx: tx },
  );
}

export async function handleOrderFailed(host: Fulfilment, orderId: string, tx: any): Promise<void> {
  // `price.product` is what addresses the event below. Without the include it
  // was always undefined, so every payment.failed event went out with no
  // owning service — and since the outbox delivers by owner, to nobody.
  const order = await tx.order.findUnique({
    where: { id: orderId },
    include: { price: { include: { product: true } } },
  });

  if (!order) return;

  // Update invoice if exists
  await tx.invoice.updateMany({
    where: { orderId: order.id, status: 'open' },
    data: { status: 'failed' },
  });

  await releasePromoCodeUsage(host, order.id, tx);
  await voidCommitmentForOrder(order.id, tx, { outbox: host.outbox });

  // Emit event
  await host.outbox.emit(
    'billing.payment.failed',
    {
      order_id: order.id,
      user_id: order.userId,
    },
    { serviceId: order.price?.product?.serviceId ?? null, tx: tx },
  );
}

/**
 * Give back the promo code a failed or expired order consumed.
 *
 * The code is redeemed when the session is paid — before the provider has
 * said anything — so an order that then fails or expires kept the redemption
 * forever. A campaign capped at 500 uses could be exhausted entirely by
 * abandoned checkouts, and a per-user limit of one (the default) meant a
 * customer whose card was declined could never use the code again, with
 * nothing in the UI explaining why.
 *
 * A refund deliberately does NOT come through here: that sale happened, and
 * restoring the redemption would let a code be farmed by buying and refunding.
 */
export async function releasePromoCodeUsage(
  host: Fulfilment,
  orderId: string,
  tx: any,
): Promise<void> {
  const released: Array<{ promo_code_id: string }> = await tx.$queryRaw(Prisma.sql`
    DELETE FROM billing.promo_code_usages
     WHERE order_id = ${orderId}::uuid
    RETURNING promo_code_id
  `);
  if (released.length === 0) return;

  const counts = new Map<string, number>();
  for (const row of released) {
    counts.set(row.promo_code_id, (counts.get(row.promo_code_id) ?? 0) + 1);
  }

  for (const [promoCodeId, count] of counts) {
    // Guarded so a miscounted code cannot be driven below zero, which would
    // silently hand out uses beyond the cap.
    const updated = await tx.promoCode.updateMany({
      where: { id: promoCodeId, currentUsageCount: { gte: count } },
      data: { currentUsageCount: { decrement: count } },
    });
    if (updated.count === 0) {
      host.logger.warn(
        `Promo code ${promoCodeId} usage count is below the ${count} use(s) order ${orderId} is giving back — left as is`,
      );
    }
  }
}

export async function grantEntitlementsForOrder(
  host: Fulfilment,
  order: any,
  tx: any,
): Promise<void> {
  const product = order.price.product;
  // Sold per item: exactly the key for the item named at checkout.
  const template = itemTemplate(product);
  let entitlementKeys: string[];
  if (template) {
    const item = (order.metadata as Record<string, unknown> | null)?.item;
    try {
      entitlementKeys = [itemKey(template, checkItem(template, item))];
    } catch {
      host.logger.error(`Order ${order.id} is for an item product but names no valid item`);
      return;
    }
  } else {
    entitlementKeys = extractEntitlementKeys(product);
  }
  const startsAt = new Date();
  // A one-time order for a priced period (a year paid once) is that period
  // of access; a price with no interval is kept for good. See orderAccessEndsAt.
  const expiresAt = orderAccessEndsAt(startsAt, order.price.interval, order.price.graceDays);

  for (const key of entitlementKeys) {
    await tx.entitlement.create({
      data: {
        userId: order.userId,
        key,
        status: 'active',
        source: 'order',
        startsAt,
        expiresAt,
        value: {
          order_id: order.id,
          product_code: product.code,
          // Records the owning service so a service-to-service read can be
          // scoped to its own entitlements (see EntitlementsService).
          service_id: product.serviceId ?? null,
        },
      },
    });

    await host.outbox.emit(
      'billing.entitlement.granted',
      {
        user_id: order.userId,
        key,
        source: 'order',
        order_id: order.id,
      },
      { serviceId: product.serviceId ?? null, tx: tx },
    );
  }
}

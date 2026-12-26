import { Injectable, Logger, NotFoundException, BadRequestException } from '@nestjs/common';
import { withoutLinkHashes } from '../../checkout/checkout-link';
import { PrismaService } from '../../common/services/prisma.service';
import { SecurityEventsService } from '../../security-events/security-events.service';
import { PaymentOrchestratorService } from '../../payment-orchestrator/payment-orchestrator.service';
import { Connector } from '../../common/connectors/connector.interface';
import { paginate } from '../../common/helpers/paginate';
import { resolveOrderBy, SortWhitelist } from '../../common/helpers/sort';

/**
 * Columns an operator can sort the order list by. Ordering happens in the
 * database over the whole filtered set — sorting the twenty rows of the current
 * page would present a page-local ranking as a global one.
 */
export const ORDER_SORT: SortWhitelist = {
  createdAt: ['createdAt'],
  amount: ['amount'],
  status: ['status'],
  userId: ['userId'],
  product: ['price', 'product', 'name'],
};

export const SUBSCRIPTION_SORT: SortWhitelist = {
  createdAt: ['createdAt'],
  status: ['status'],
  currentPeriodEnd: ['currentPeriodEnd'],
  userId: ['userId'],
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The order list's filter, shared with the CSV export so an exported file is
 * the same set of records the operator was looking at — an export that quietly
 * dropped the filter would be worse than no export.
 */
export function buildOrderWhere(params: { status?: string; userId?: string; search?: string }) {
  const where: any = {};
  if (params.status) where.status = params.status;
  if (params.userId) where.userId = params.userId;

  const term = params.search?.trim();
  if (term) {
    where.OR = [
      // A pasted UUID should hit its record exactly rather than by substring.
      ...(UUID_RE.test(term) ? [{ id: term }, { userId: term }] : []),
      { externalId: { contains: term, mode: 'insensitive' } },
      { userId: { contains: term, mode: 'insensitive' } },
      { paymentIntents: { some: { providerIntentId: { contains: term } } } },
    ];
  }
  return where;
}

/** An order as the admin sees it: not the hashes of the links that open it. */
function shown<T extends { metadata?: unknown }>(order: T): T {
  return { ...order, metadata: withoutLinkHashes(order.metadata) };
}

@Injectable()
export class AdminOrdersService {
  private readonly logger = new Logger(AdminOrdersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly paymentOrchestrator: PaymentOrchestratorService,
    private readonly securityEvents: SecurityEventsService,
  ) {}

  /**
   * A support ticket carries an order number or a payment reference, not a
   * UUID — but `userId` (exact match) was the only way in, so the admin could
   * only find a record for someone who already knew the answer. `search`
   * accepts what an operator actually has and matches it across the identifiers
   * the order is reachable by. `userId` stays for existing callers.
   */
  async getOrders(params: {
    status?: string;
    userId?: string;
    search?: string;
    page?: number;
    limit?: number;
    sortBy?: string;
    sortOrder?: string;
  }) {
    const { status, userId, search, page, limit, sortBy, sortOrder } = params;
    const where = buildOrderWhere({ status, userId, search });

    const found = await paginate(this.prisma.order, where, {
      page,
      limit,
      orderBy: resolveOrderBy(ORDER_SORT, { createdAt: 'desc' }, sortBy, sortOrder),
      include: { price: { include: { product: true } }, paymentIntents: true },
    });
    return { ...found, items: found.items.map((order) => shown(order as { metadata?: unknown })) };
  }

  async getOrderById(id: string) {
    const order = await this.prisma.order.findUnique({
      where: { id },
      include: {
        price: { include: { product: true } },
        paymentIntents: true,
        invoices: true,
        affiliateCommissions: true,
      },
    });
    if (!order) throw new NotFoundException(`Order not found: ${id}`);
    return shown(order);
  }

  async refundOrder(id: string) {
    const order = await this.prisma.order.findUnique({
      where: { id },
      include: { paymentIntents: { include: { unapplied: true } } },
    });
    if (!order) throw new NotFoundException(`Order not found: ${id}`);
    if (order.status !== 'paid') {
      throw new BadRequestException(`Order is not in paid status`);
    }

    // Find the successful payment intent and transition it to refunded
    // This will revoke entitlements and update invoices via the orchestrator
    // Read the live subscription before the transition ends it: the orchestrator
    // sets status to `ended`, and stopping the provider's billing afterwards
    // needs the rail and the provider's own subscription id from that row.
    const paidFor = await this.paymentOrchestrator.subscriptionPaidBy(order);

    const paidIntent = order.paymentIntents.find((pi) => pi.status === 'paid' && !pi.unapplied);
    if (paidIntent) {
      // Issue the provider refund BEFORE the DB transition: applyStateTransition
      // revokes entitlements + reverses credits, so if we did that first and the
      // provider refund then failed, the customer would lose access without ever
      // getting their money back. For rails that can't refund programmatically
      // (IAP, crypto) this is a no-op and the refund is handled out-of-band.
      await this.issueProviderRefund(paidIntent, order);
      await this.paymentOrchestrator.applyStateTransition(
        paidIntent.id,
        'refunded',
        undefined,
        // The operator's refund and its record commit together.
        (tx) =>
          this.securityEvents.recordChange(
            {
              event: 'order.refunded_by_operator',
              targetId: id,
              details: { paymentIntentId: paidIntent.id },
            },
            tx,
          ),
      );
    } else {
      // Fallback: no paid intent found, just update order status directly
      this.logger.warn(`No paid payment intent found for order ${id}, updating status directly`);
      await this.prisma.$transaction(async (tx) => {
        await tx.order.update({ where: { id }, data: { status: 'refunded' } });
        await this.securityEvents.recordChange(
          { event: 'order.refunded_by_operator', targetId: id },
          tx,
        );
      });
    }

    // Outside the fulfilment transaction on purpose: this is a network call to
    // the provider, and holding a money transaction open across it is how a
    // slow rail turns into lock contention on every paid order. Failing here
    // must not undo the refund either — the money is already back — so it is
    // logged loudly for someone to finish by hand.
    //
    // Only for what the refund did to the subscription: an old month's refund
    // leaves it running, and the provider must go on charging for it.
    const after = paidFor
      ? await this.prisma.subscription.findUnique({ where: { id: paidFor.id } })
      : null;
    const ended = paidFor?.status !== 'ended' && after?.status === 'ended';
    const stopping = !!after && !ended && !paidFor.cancelAtPeriodEnd && after.cancelAtPeriodEnd;
    if (paidFor?.providerSubscriptionId && (ended || stopping)) {
      try {
        const stopped = await this.paymentOrchestrator.cancelProviderSubscription(
          paidFor,
          stopping,
        );
        if (!stopped) {
          this.logger.warn(
            `Order ${id} refunded, but the rail did not confirm cancelling subscription ${paidFor.id}: check ${paidFor.rail ?? 'the provider'} before the next billing date`,
          );
        }
      } catch (error: any) {
        this.logger.error(
          `Order ${id} refunded, but cancelling subscription ${paidFor.id} at the provider failed: ${error.message}. It will bill again unless cancelled manually.`,
        );
      }
    }

    const result = await this.prisma.order.findUnique({
      where: { id },
      include: { paymentIntents: true },
    });
    return result && shown(result);
  }

  /**
   * Ask the rail's connector to refund the charge, when it supports it. Throws
   * if the provider refund fails so the caller aborts before touching the DB —
   * a failed refund must not silently revoke the customer's access. Rails that
   * can't refund programmatically are skipped (refund handled out-of-band).
   */
  private async issueProviderRefund(paidIntent: any, order: any): Promise<void> {
    let connector: Connector | undefined;
    try {
      connector = this.paymentOrchestrator.getAdapter(paidIntent.rail) as Connector;
    } catch {
      this.logger.warn(
        `No connector for rail ${paidIntent.rail} — marking order ${order.id} refunded in DB only (refund the provider manually)`,
      );
      return;
    }

    const supportsRefund = connector.capabilities?.().supportsRefund && !!connector.refund;
    if (!supportsRefund) {
      this.logger.warn(
        `Rail ${paidIntent.rail} has no programmatic refund — order ${order.id} refunded in DB only (refund the provider manually)`,
      );
      return;
    }
    if (!paidIntent.providerIntentId) {
      throw new BadRequestException(
        `Cannot refund order ${order.id}: paid intent has no providerIntentId`,
      );
    }

    const result = await connector.refund!({
      providerIntentId: paidIntent.providerIntentId,
      amount: Number(order.amount),
      currency: order.currency,
    });
    if (!result.refunded) {
      throw new BadRequestException(`Provider refund did not succeed for order ${order.id}`);
    }
    this.logger.log(
      `Provider refund issued for order ${order.id} (${paidIntent.rail}, refund ${result.providerRefundId ?? 'n/a'})`,
    );
  }

  async getSubscriptions(params: {
    status?: string;
    userId?: string;
    page?: number;
    limit?: number;
    sortBy?: string;
    sortOrder?: string;
  }) {
    const { status, userId, page, limit, sortBy, sortOrder } = params;
    const where: any = {};
    if (status) where.status = status;
    if (userId) where.userId = userId;

    return paginate(this.prisma.subscription, where, {
      page,
      limit,
      orderBy: resolveOrderBy(SUBSCRIPTION_SORT, { createdAt: 'desc' }, sortBy, sortOrder),
      include: { price: { include: { product: true } } },
    });
  }

  async cancelSubscription(id: string) {
    const sub = await this.prisma.subscription.findUnique({ where: { id } });
    if (!sub) throw new NotFoundException(`Subscription not found: ${id}`);

    // Stop the provider billing immediately, then revoke entitlements and emit
    // the domain event through the orchestrator — a bare status write left the
    // provider charging and downstream services (and the user's access) stale.
    await this.paymentOrchestrator.cancelProviderSubscription(sub, false);
    await this.paymentOrchestrator.endSubscription(id, 'cancelled_at_period_end');

    return this.prisma.subscription.findUnique({ where: { id } });
  }
}

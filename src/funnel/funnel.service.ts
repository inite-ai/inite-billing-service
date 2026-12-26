import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PrismaService } from '../common/services/prisma.service';
import { DistributedLockService } from '../common/locks/distributed-lock.service';
import { FunnelPipeline } from './funnel-pipeline';
import { FunnelReports } from './funnel-reports';

/**
 * The funnel, as the rest of the service calls it: the events are written
 * and the scheduled scans run here; the admin's read models are answered by
 * `funnel-reports` (numbers and lists) and `funnel-pipeline` (the kanban),
 * with the same arguments.
 */
@Injectable()
export class FunnelService {
  private readonly logger = new Logger(FunnelService.name);

  private readonly reports: FunnelReports;
  private readonly pipeline: FunnelPipeline;

  constructor(
    private readonly prisma: PrismaService,
    private readonly lock: DistributedLockService,
  ) {
    this.reports = new FunnelReports(prisma);
    this.pipeline = new FunnelPipeline(prisma);
  }

  /**
   * Track a funnel event
   */
  async track(data: {
    userId: string;
    eventType: string;
    stage: string;
    sessionId?: string;
    orderId?: string;
    productId?: string;
    serviceId?: string;
    amount?: number;
    currency?: string;
    properties?: Record<string, any>;
  }): Promise<void> {
    try {
      await this.prisma.funnelEvent.create({
        data: {
          userId: data.userId,
          eventType: data.eventType,
          stage: data.stage,
          sessionId: data.sessionId,
          orderId: data.orderId,
          productId: data.productId,
          serviceId: data.serviceId,
          amount: data.amount,
          currency: data.currency,
          properties: data.properties ?? {},
        },
      });
    } catch (error: any) {
      this.logger.error(
        `Failed to track funnel event ${data.eventType}: ${error.message}`,
        error.stack,
      );
    }
  }

  /**
   * Process all automated funnel actions.
   * Runs every 15 minutes.
   */
  @Cron('0 */15 * * * *')
  async processAutomatedActions(): Promise<void> {
    // One instance at a time — otherwise every replica emits duplicate funnel
    // events and races the stale-order cleanup.
    await this.lock.runWithLock('funnel-automated-actions', 5 * 60_000, async () => {
      await this.detectAbandonedCheckouts();
      await this.detectChurningSubscriptions();
      await this.cleanupStaleOrders();
    });
  }

  /**
   * Delete orders with status 'created' older than 24 hours that have no payment intents.
   * These are abandoned checkout sessions that never proceeded to payment.
   */
  async cleanupStaleOrders(): Promise<number> {
    const cutoff = new Date(Date.now() - 24 * 60 * 60 * 1000); // 24h ago
    const result = await this.prisma.order.deleteMany({
      where: {
        status: 'created',
        createdAt: { lt: cutoff },
        paymentIntents: { none: {} },
      },
    });
    if (result.count > 0) {
      this.logger.log(`Cleaned up ${result.count} stale orders`);
    }
    return result.count;
  }

  /**
   * Detect abandoned checkouts (orders created >1hr ago, still in 'created' status).
   */
  /** Scan window / page size for the abandoned-checkout sweep. */
  private static readonly ABANDONED_WINDOW_MS = 3 * 24 * 60 * 60 * 1000; // 3 days
  private static readonly ABANDONED_BATCH = 200;

  async detectAbandonedCheckouts(): Promise<number> {
    const now = Date.now();
    const oneHourAgo = new Date(now - 60 * 60 * 1000);
    // 'created' orders are never cleaned up, so scanning ALL of them (with a
    // per-order existence check) grew unbounded and N+1 every 15 minutes. Bound
    // the scan to a recent window — every abandonment is caught within it — and
    // page through it, checking existing events one batch at a time.
    const windowStart = new Date(now - FunnelService.ABANDONED_WINDOW_MS);
    const detectedAt = new Date(now).toISOString();

    let count = 0;
    let cursor: string | undefined;

    for (;;) {
      const staleOrders = await this.prisma.order.findMany({
        where: {
          status: 'created',
          createdAt: { gte: windowStart, lt: oneHourAgo },
        },
        include: { price: { include: { product: true } } },
        orderBy: { id: 'asc' },
        take: FunnelService.ABANDONED_BATCH,
        ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
      });

      if (staleOrders.length === 0) break;
      cursor = staleOrders[staleOrders.length - 1].id;

      // One query for the whole batch instead of one per order (kills the N+1).
      const orderIds = staleOrders.map((o) => o.id);
      const existing = await this.prisma.funnelEvent.findMany({
        where: { orderId: { in: orderIds }, eventType: 'checkout_abandoned' },
        select: { orderId: true },
      });
      const alreadyAbandoned = new Set(existing.map((e) => e.orderId));

      for (const order of staleOrders) {
        if (alreadyAbandoned.has(order.id)) continue;

        await this.track({
          userId: order.userId,
          eventType: 'checkout_abandoned',
          stage: 'churned',
          orderId: order.id,
          productId: order.price?.product?.id,
          serviceId: order.price?.product?.serviceId ?? undefined,
          amount: Number(order.amount),
          currency: order.currency,
          properties: { detectedAt },
        });
        count++;
      }

      if (staleOrders.length < FunnelService.ABANDONED_BATCH) break;
    }

    if (count > 0) {
      this.logger.log(`Detected ${count} abandoned checkouts`);
    }

    return count;
  }

  // Follow-up sending moved to OutreachService (src/outreach): real follow_up_sent
  // events are now tracked there on actual send, keeping the kanban badge working.

  /**
   * Detect churning subscriptions.
   * Finds subscriptions where currentPeriodEnd is within 3 days and cancelAtPeriodEnd=true.
   */
  async detectChurningSubscriptions(): Promise<number> {
    const threeDaysFromNow = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000);

    const churningSubscriptions = await this.prisma.subscription.findMany({
      where: {
        status: 'active',
        cancelAtPeriodEnd: true,
        currentPeriodEnd: { lte: threeDaysFromNow },
      },
      include: {
        price: { include: { product: true } },
      },
    });

    let count = 0;

    for (const sub of churningSubscriptions) {
      // Check if subscription_churning event already exists
      const existing = await this.prisma.funnelEvent.findFirst({
        where: {
          userId: sub.userId,
          eventType: 'subscription_churning',
          properties: {
            path: ['subscriptionId'],
            equals: sub.id,
          },
        },
      });

      if (existing) continue;

      await this.track({
        userId: sub.userId,
        eventType: 'subscription_churning',
        stage: 'churned',
        productId: sub.price?.product?.id,
        serviceId: sub.price?.product?.serviceId ?? undefined,
        properties: {
          subscriptionId: sub.id,
          currentPeriodEnd: sub.currentPeriodEnd?.toISOString(),
          detectedAt: new Date().toISOString(),
        },
      });

      count++;
    }

    if (count > 0) {
      this.logger.log(`Detected ${count} churning subscriptions`);
    }

    return count;
  }

  /**
   * Get funnel metrics for admin dashboard
   */
  async getFunnelMetrics(params: { serviceId?: string; from?: Date; to?: Date }) {
    return this.reports.getFunnelMetrics(params);
  }

  /**
   * Get user journey timeline
   */
  async getUserJourney(userId: string) {
    return this.reports.getUserJourney(userId);
  }

  /**
   * Get funnel breakdown by time period
   */
  async getFunnelTimeSeries(params: {
    serviceId?: string;
    from: Date;
    to: Date;
    granularity: 'day' | 'week' | 'month';
  }) {
    return this.reports.getFunnelTimeSeries(params);
  }

  /**
   * Get pipeline data for admin kanban view.
   * Groups users by their latest funnel stage.
   */
  async getPipelineData(serviceId?: string) {
    return this.pipeline.getPipelineData(serviceId);
  }

  /**
   * Get abandoned checkout orders with funnel event data (for admin listing)
   */
  async getAbandonedCheckouts(params: { page?: number; limit?: number }) {
    return this.reports.getAbandonedCheckouts(params);
  }
}

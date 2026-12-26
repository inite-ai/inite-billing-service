import { Prisma } from '@prisma/client';
import { PrismaService } from '../common/services/prisma.service';

/**
 * The funnel as numbers and lists for the admin pages: stage counts and
 * conversion, the same by period, one user's journey, and the abandoned
 * checkouts. Reads only.
 */
export class FunnelReports {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Get funnel metrics for admin dashboard
   */
  async getFunnelMetrics(params: { serviceId?: string; from?: Date; to?: Date }): Promise<{
    stages: Array<{
      stage: string;
      count: number;
      conversionRate: number;
    }>;
    totalEvents: number;
    abandonedCheckouts: number;
    conversionRate: number;
  }> {
    const where: any = {};
    if (params.serviceId) where.serviceId = params.serviceId;
    if (params.from || params.to) {
      where.createdAt = {};
      if (params.from) where.createdAt.gte = params.from;
      if (params.to) where.createdAt.lte = params.to;
    }

    // Get counts per stage
    const stageOrder = ['awareness', 'checkout', 'payment', 'conversion', 'retention', 'churned'];

    const stageCounts = await this.prisma.funnelEvent.groupBy({
      by: ['stage'],
      where,
      _count: { id: true },
    });

    const stageMap = new Map(stageCounts.map((s) => [s.stage, s._count.id]));

    const stages = stageOrder.map((stage, index) => {
      const count = stageMap.get(stage) || 0;
      const prevCount = index > 0 ? stageMap.get(stageOrder[index - 1]) || 0 : 0;
      const conversionRate = index === 0 ? 100 : prevCount > 0 ? (count / prevCount) * 100 : 0;
      return { stage, count, conversionRate: Math.round(conversionRate * 100) / 100 };
    });

    const totalEvents = stageCounts.reduce((sum, s) => sum + s._count.id, 0);

    // Get abandoned checkouts count
    const abandonedCheckouts = await this.prisma.funnelEvent.count({
      where: { ...where, eventType: 'checkout_abandoned' },
    });

    // Conversion rate: checkout_started -> payment_completed
    const checkoutStartedCount = await this.prisma.funnelEvent.count({
      where: { ...where, eventType: 'checkout_started' },
    });
    const paymentCompletedCount = await this.prisma.funnelEvent.count({
      where: { ...where, eventType: 'payment_completed' },
    });
    const conversionRate =
      checkoutStartedCount > 0
        ? Math.round((paymentCompletedCount / checkoutStartedCount) * 100 * 100) / 100
        : 0;

    return { stages, totalEvents, abandonedCheckouts, conversionRate };
  }

  /**
   * Get user journey timeline
   */
  async getUserJourney(userId: string) {
    return this.prisma.funnelEvent.findMany({
      where: { userId },
      orderBy: { createdAt: 'asc' },
    });
  }

  /**
   * Get funnel breakdown by time period
   */
  async getFunnelTimeSeries(params: {
    serviceId?: string;
    from: Date;
    to: Date;
    granularity: 'day' | 'week' | 'month';
  }): Promise<
    Array<{
      period: string;
      checkoutStarted: number;
      paymentCompleted: number;
      subscriptionCreated: number;
      abandoned: number;
      conversionRate: number;
    }>
  > {
    const truncFn =
      params.granularity === 'day' ? 'day' : params.granularity === 'week' ? 'week' : 'month';

    // Use Prisma.sql tagged template literals to prevent SQL injection

    const truncSql =
      truncFn === 'day'
        ? Prisma.sql`day`
        : truncFn === 'week'
          ? Prisma.sql`week`
          : Prisma.sql`month`;

    const rows: Array<{
      period: Date;
      event_type: string;
      cnt: bigint;
    }> = params.serviceId
      ? await this.prisma.$queryRaw`
          SELECT date_trunc(${truncSql}, created_at) AS period,
                 event_type,
                 COUNT(*)::bigint AS cnt
          FROM billing.funnel_events
          WHERE created_at >= ${params.from} AND created_at <= ${params.to}
            AND service_id = ${params.serviceId}::uuid
          GROUP BY period, event_type
          ORDER BY period`
      : await this.prisma.$queryRaw`
          SELECT date_trunc(${truncSql}, created_at) AS period,
                 event_type,
                 COUNT(*)::bigint AS cnt
          FROM billing.funnel_events
          WHERE created_at >= ${params.from} AND created_at <= ${params.to}
          GROUP BY period, event_type
          ORDER BY period`;

    // Group by period
    const periodMap = new Map<
      string,
      {
        checkoutStarted: number;
        paymentCompleted: number;
        subscriptionCreated: number;
        abandoned: number;
      }
    >();

    for (const row of rows) {
      const key = row.period.toISOString();
      if (!periodMap.has(key)) {
        periodMap.set(key, {
          checkoutStarted: 0,
          paymentCompleted: 0,
          subscriptionCreated: 0,
          abandoned: 0,
        });
      }
      const entry = periodMap.get(key)!;
      const count = Number(row.cnt);

      if (row.event_type === 'checkout_started') entry.checkoutStarted = count;
      else if (row.event_type === 'payment_completed') entry.paymentCompleted = count;
      else if (row.event_type === 'subscription_created') entry.subscriptionCreated = count;
      else if (row.event_type === 'checkout_abandoned') entry.abandoned = count;
    }

    return Array.from(periodMap.entries()).map(([period, data]) => ({
      period,
      ...data,
      conversionRate:
        data.checkoutStarted > 0
          ? Math.round((data.paymentCompleted / data.checkoutStarted) * 100 * 100) / 100
          : 0,
    }));
  }

  /**
   * Get abandoned checkout orders with funnel event data (for admin listing)
   */
  async getAbandonedCheckouts(params: { page?: number; limit?: number }) {
    const page = params.page || 1;
    const limit = params.limit || 20;
    const skip = (page - 1) * limit;

    const [items, total] = await Promise.all([
      this.prisma.funnelEvent.findMany({
        where: { eventType: 'checkout_abandoned' },
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
      }),
      this.prisma.funnelEvent.count({
        where: { eventType: 'checkout_abandoned' },
      }),
    ]);

    // Enrich with order data
    const enriched = await Promise.all(
      items.map(async (event) => {
        let order = null;
        if (event.orderId) {
          order = await this.prisma.order.findUnique({
            where: { id: event.orderId },
            include: { price: { include: { product: true } } },
          });
        }
        return {
          ...event,
          order,
          timeSinceCreation: order ? Date.now() - new Date(order.createdAt).getTime() : null,
        };
      }),
    );

    return {
      items: enriched,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }
}

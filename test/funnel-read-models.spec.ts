import { FunnelService } from '../src/funnel/funnel.service';

/**
 * What the funnel's read models and the churn scan answer, held before the
 * read models move out of `funnel.service.ts`: nothing exercised
 * `getFunnelMetrics`, `getFunnelTimeSeries`, `getPipelineData`,
 * `getAbandonedCheckouts`, `getUserJourney` or `detectChurningSubscriptions`.
 */
describe('funnel read models', () => {
  let prisma: any;
  let service: FunnelService;
  const at = (iso: string) => new Date(iso);

  beforeEach(() => {
    prisma = {
      funnelEvent: {
        create: jest.fn().mockResolvedValue({}),
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
        groupBy: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
      },
      order: { findUnique: jest.fn().mockResolvedValue(null) },
      product: { findUnique: jest.fn().mockResolvedValue(null) },
      subscription: { findMany: jest.fn().mockResolvedValue([]) },
      $queryRaw: jest.fn().mockResolvedValue([]),
    };
    service = new FunnelService(prisma, {
      runWithLock: (_k: string, _t: number, fn: () => Promise<void>) => fn(),
    } as any);
  });

  describe('getFunnelMetrics', () => {
    it('gives each stage its count and its rate against the stage before', async () => {
      prisma.funnelEvent.groupBy.mockResolvedValue([
        { stage: 'awareness', _count: { id: 200 } },
        { stage: 'checkout', _count: { id: 50 } },
        { stage: 'payment', _count: { id: 30 } },
        { stage: 'churned', _count: { id: 7 } },
      ]);
      prisma.funnelEvent.count.mockImplementation(async ({ where }: any) =>
        where.eventType === 'checkout_abandoned'
          ? 7
          : where.eventType === 'checkout_started'
            ? 48
            : 16,
      );
      const from = at('2026-01-01T00:00:00Z');
      const to = at('2026-02-01T00:00:00Z');

      const result = await service.getFunnelMetrics({ serviceId: 'svc-1', from, to });

      expect(result).toEqual({
        stages: [
          { stage: 'awareness', count: 200, conversionRate: 100 },
          { stage: 'checkout', count: 50, conversionRate: 25 },
          { stage: 'payment', count: 30, conversionRate: 60 },
          { stage: 'conversion', count: 0, conversionRate: 0 },
          { stage: 'retention', count: 0, conversionRate: 0 },
          { stage: 'churned', count: 7, conversionRate: 0 },
        ],
        totalEvents: 287,
        abandonedCheckouts: 7,
        conversionRate: 33.33,
      });
      const where = { serviceId: 'svc-1', createdAt: { gte: from, lte: to } };
      expect(prisma.funnelEvent.groupBy).toHaveBeenCalledWith({
        by: ['stage'],
        where,
        _count: { id: true },
      });
      expect(prisma.funnelEvent.count.mock.calls.map((c: any) => c[0])).toEqual([
        { where: { ...where, eventType: 'checkout_abandoned' } },
        { where: { ...where, eventType: 'checkout_started' } },
        { where: { ...where, eventType: 'payment_completed' } },
      ]);
    });

    it('with no filter and no events answers zeros', async () => {
      const result = await service.getFunnelMetrics({});
      expect(prisma.funnelEvent.groupBy.mock.calls[0][0].where).toEqual({});
      expect(result.totalEvents).toBe(0);
      expect(result.conversionRate).toBe(0);
      expect(result.stages[0]).toEqual({ stage: 'awareness', count: 0, conversionRate: 100 });
    });
  });

  it('getUserJourney reads one user oldest first', async () => {
    const rows = [{ id: 'e1' }];
    prisma.funnelEvent.findMany.mockResolvedValue(rows);
    await expect(service.getUserJourney('user-1')).resolves.toBe(rows);
    expect(prisma.funnelEvent.findMany).toHaveBeenCalledWith({
      where: { userId: 'user-1' },
      orderBy: { createdAt: 'asc' },
    });
  });

  describe('getFunnelTimeSeries', () => {
    const from = at('2026-03-01T00:00:00Z');
    const to = at('2026-03-31T00:00:00Z');
    const sqlOf = (call: any[]) => (call[0] as string[]).join('?').replace(/\s+/g, ' ').trim();

    it('groups the rows by period and computes the rate', async () => {
      const d1 = at('2026-03-01T00:00:00Z');
      const d2 = at('2026-03-02T00:00:00Z');
      prisma.$queryRaw.mockResolvedValue([
        { period: d1, event_type: 'checkout_started', cnt: 8n },
        { period: d1, event_type: 'payment_completed', cnt: 3n },
        { period: d1, event_type: 'something_else', cnt: 99n },
        { period: d2, event_type: 'subscription_created', cnt: 2n },
        { period: d2, event_type: 'checkout_abandoned', cnt: 5n },
      ]);

      const result = await service.getFunnelTimeSeries({ from, to, granularity: 'day' });

      expect(result).toEqual([
        {
          period: d1.toISOString(),
          checkoutStarted: 8,
          paymentCompleted: 3,
          subscriptionCreated: 0,
          abandoned: 0,
          conversionRate: 37.5,
        },
        {
          period: d2.toISOString(),
          checkoutStarted: 0,
          paymentCompleted: 0,
          subscriptionCreated: 2,
          abandoned: 5,
          conversionRate: 0,
        },
      ]);
      const call = prisma.$queryRaw.mock.calls[0];
      expect(sqlOf(call)).toBe(
        'SELECT date_trunc(?, created_at) AS period, event_type, COUNT(*)::bigint AS cnt ' +
          'FROM billing.funnel_events WHERE created_at >= ? AND created_at <= ? ' +
          'GROUP BY period, event_type ORDER BY period',
      );
      expect(call[1].strings).toEqual(['day']);
      expect(call.slice(2)).toEqual([from, to]);
    });

    it.each([
      ['week', 'week'],
      ['month', 'month'],
      ['anything', 'month'],
    ])('granularity %s truncates to %s and a service narrows the query', async (given, unit) => {
      await service.getFunnelTimeSeries({
        from,
        to,
        granularity: given as any,
        serviceId: 'svc-1',
      });
      const call = prisma.$queryRaw.mock.calls[0];
      expect(sqlOf(call)).toBe(
        'SELECT date_trunc(?, created_at) AS period, event_type, COUNT(*)::bigint AS cnt ' +
          'FROM billing.funnel_events WHERE created_at >= ? AND created_at <= ? ' +
          'AND service_id = ?::uuid GROUP BY period, event_type ORDER BY period',
      );
      expect(call[1].strings).toEqual([unit]);
      expect(call.slice(2)).toEqual([from, to, 'svc-1']);
    });
  });

  describe('getPipelineData', () => {
    const event = (over: Record<string, any>) => ({
      id: 'e',
      userId: 'u',
      eventType: 'checkout_started',
      stage: 'checkout',
      orderId: null,
      productId: null,
      amount: null,
      currency: null,
      properties: null,
      createdAt: at('2026-03-05T10:00:00Z'),
      ...over,
    });

    it('puts each user in the stage of their latest event and enriches the card', async () => {
      // Newest first, as the query orders them.
      prisma.funnelEvent.findMany.mockResolvedValue([
        event({ id: 'e5', userId: 'u3', eventType: 'unknown_event', stage: 'awareness' }),
        event({ id: 'e4', userId: 'u2', eventType: 'follow_up_sent', stage: 'churned' }),
        event({
          id: 'e3',
          userId: 'u1',
          eventType: 'payment_completed',
          stage: 'payment',
          orderId: 'o1',
          amount: 25.5,
          currency: 'USD',
        }),
        event({ id: 'e2', userId: 'u2', eventType: 'checkout_abandoned', orderId: 'o2' }),
        event({ id: 'e1', userId: 'u1', eventType: 'checkout_started', orderId: 'o1' }),
        event({
          id: 'e0',
          userId: 'u4',
          eventType: 'subscription_churning',
          productId: 'p9',
          properties: { subscriptionId: 's1' },
        }),
        event({ id: 'e-1', userId: 'u5', eventType: 'weird', stage: 'nowhere' }),
      ]);
      prisma.order.findUnique.mockImplementation(async ({ where }: any) =>
        where.id === 'o1'
          ? {
              amount: 99,
              currency: 'EUR',
              price: { product: { name: 'Pro', service: { name: 'Club' } } },
            }
          : null,
      );
      prisma.product.findUnique.mockResolvedValue({ name: 'Team', service: { name: 'Health' } });

      const result = await service.getPipelineData('svc-1');

      expect(prisma.funnelEvent.findMany).toHaveBeenCalledWith({
        where: { serviceId: 'svc-1' },
        orderBy: { createdAt: 'desc' },
      });
      expect(result.stages.map((s) => [s.stage, s.items.map((i) => i.id)])).toEqual([
        ['checkout', ['e5', 'e-1']],
        ['payment', []],
        ['conversion', ['e3']],
        ['retention', []],
        ['churning', ['e0']],
        ['churned', ['e4']],
      ]);
      expect(result.stages[2].items[0]).toEqual({
        id: 'e3',
        userId: 'u1',
        orderId: 'o1',
        productName: 'Pro',
        serviceName: 'Club',
        amount: 25.5,
        currency: 'USD',
        eventType: 'payment_completed',
        stage: 'conversion',
        createdAt: '2026-03-05T10:00:00.000Z',
        properties: undefined,
        hasFollowUp: false,
      });
      expect(result.stages[4].items[0]).toMatchObject({
        productName: 'Team',
        serviceName: 'Health',
        orderId: undefined,
        properties: { subscriptionId: 's1' },
      });
      expect(result.stages[5].items[0]).toMatchObject({ userId: 'u2', hasFollowUp: true });
      expect(result.stats).toEqual({
        total: 5,
        conversionRate: 100,
        abandonedCount: 1,
        activeSubscriptions: 0,
        churningCount: 1,
        totalValue: 25.5,
      });
    });

    it('takes amount and currency from the order when the event has none, and survives a failed lookup', async () => {
      prisma.funnelEvent.findMany.mockResolvedValue([
        event({ id: 'a', userId: 'u1', orderId: 'o1' }),
        event({ id: 'b', userId: 'u2', orderId: 'o-broken' }),
        event({ id: 'c', userId: 'u3', productId: 'p-broken' }),
      ]);
      prisma.order.findUnique.mockImplementation(async ({ where }: any) => {
        if (where.id === 'o-broken') throw new Error('db');
        return { amount: 12, currency: 'BRL', price: null };
      });
      prisma.product.findUnique.mockRejectedValue(new Error('db'));

      const result = await service.getPipelineData();

      expect(prisma.funnelEvent.findMany.mock.calls[0][0].where).toEqual({});
      const [a, b, c] = result.stages[0].items;
      expect(a).toMatchObject({ amount: 12, currency: 'BRL', productName: undefined });
      expect(b).toMatchObject({ amount: undefined, currency: undefined });
      expect(c).toMatchObject({ productName: undefined, serviceName: undefined });
    });

    it('shows at most fifty cards in a stage and counts them all', async () => {
      prisma.funnelEvent.findMany.mockResolvedValue(
        Array.from({ length: 60 }, (_, i) =>
          event({ id: `e${i}`, userId: `u${i}`, eventType: 'subscription_created' }),
        ),
      );
      const result = await service.getPipelineData();
      expect(result.stages[3].items).toHaveLength(50);
      expect(result.stats.activeSubscriptions).toBe(60);
      expect(result.stats.total).toBe(60);
    });
  });

  describe('getAbandonedCheckouts', () => {
    it('pages the abandoned events and attaches each order', async () => {
      jest.spyOn(Date, 'now').mockReturnValue(at('2026-03-05T12:00:00Z').getTime());
      const order = { id: 'o1', createdAt: at('2026-03-05T10:00:00Z') };
      prisma.funnelEvent.findMany.mockResolvedValue([
        { id: 'e1', orderId: 'o1' },
        { id: 'e2', orderId: null },
      ]);
      prisma.funnelEvent.count.mockResolvedValue(45);
      prisma.order.findUnique.mockResolvedValue(order);

      const result = await service.getAbandonedCheckouts({ page: 3, limit: 20 });
      jest.restoreAllMocks();

      expect(prisma.funnelEvent.findMany).toHaveBeenCalledWith({
        where: { eventType: 'checkout_abandoned' },
        orderBy: { createdAt: 'desc' },
        skip: 40,
        take: 20,
      });
      expect(prisma.order.findUnique).toHaveBeenCalledTimes(1);
      expect(prisma.order.findUnique).toHaveBeenCalledWith({
        where: { id: 'o1' },
        include: { price: { include: { product: true } } },
      });
      expect(result).toEqual({
        items: [
          { id: 'e1', orderId: 'o1', order, timeSinceCreation: 2 * 3_600_000 },
          { id: 'e2', orderId: null, order: null, timeSinceCreation: null },
        ],
        total: 45,
        page: 3,
        limit: 20,
        totalPages: 3,
      });
    });

    it('defaults to the first page of twenty', async () => {
      const result = await service.getAbandonedCheckouts({});
      expect(prisma.funnelEvent.findMany.mock.calls[0][0]).toMatchObject({ skip: 0, take: 20 });
      expect(result).toMatchObject({ page: 1, limit: 20, total: 0, totalPages: 0 });
    });
  });

  describe('detectChurningSubscriptions', () => {
    it('records one event per subscription about to lapse and skips one already recorded', async () => {
      const end = at('2026-03-07T00:00:00Z');
      prisma.subscription.findMany.mockResolvedValue([
        {
          id: 's1',
          userId: 'u1',
          currentPeriodEnd: end,
          price: { product: { id: 'p1', serviceId: 'svc-1' } },
        },
        { id: 's2', userId: 'u2', currentPeriodEnd: end, price: null },
        { id: 's3', userId: 'u3', currentPeriodEnd: end, price: { product: { id: 'p3' } } },
      ]);
      prisma.funnelEvent.findFirst.mockImplementation(async ({ where }: any) =>
        where.userId === 'u2' ? { id: 'seen' } : null,
      );

      await expect(service.detectChurningSubscriptions()).resolves.toBe(2);

      expect(prisma.subscription.findMany.mock.calls[0][0]).toMatchObject({
        where: { status: 'active', cancelAtPeriodEnd: true },
        include: { price: { include: { product: true } } },
      });
      expect(prisma.funnelEvent.findFirst.mock.calls[0][0]).toEqual({
        where: {
          userId: 'u1',
          eventType: 'subscription_churning',
          properties: { path: ['subscriptionId'], equals: 's1' },
        },
      });
      const created = prisma.funnelEvent.create.mock.calls.map((c: any) => c[0].data);
      expect(created).toHaveLength(2);
      expect(created[0]).toMatchObject({
        userId: 'u1',
        eventType: 'subscription_churning',
        stage: 'churned',
        productId: 'p1',
        serviceId: 'svc-1',
        properties: { subscriptionId: 's1', currentPeriodEnd: end.toISOString() },
      });
      expect(created[1]).toMatchObject({ userId: 'u3', productId: 'p3', serviceId: undefined });
    });
  });
});

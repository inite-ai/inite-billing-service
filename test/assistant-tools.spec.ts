import { createHash } from 'crypto';
import { AssistantService } from '../src/assistant/assistant.service';

/**
 * The assistant's read tools, held before they move out of
 * `assistant.service.ts`: which tools a role is offered, what each one reads,
 * that a person's tools read only that person's rows (the user id is the
 * caller's, never an argument of the model), that an admin tool refuses
 * anyone else, and that an action tool only proposes.
 */
describe('assistant tools', () => {
  let prisma: any;
  let funnel: any;
  let promo: any;
  let search: any;
  let recs: any;
  let registry: any;
  let actions: any;
  let service: any;
  const ctx = { conversationId: 'conv-1', toolUseId: 'tu-1' };

  const USER_TOOLS = [
    'get_my_orders',
    'get_my_subscriptions',
    'get_my_entitlements',
    'get_catalog',
    'get_my_referral_stats',
    'recommend_products',
    'search_catalog',
    'validate_promo_code',
  ];
  const ADMIN_TOOLS = [
    'get_admin_stats',
    'search_orders',
    'get_funnel_metrics',
    'get_abandoned_checkouts',
    'get_services',
    'get_promo_codes',
  ];

  beforeEach(() => {
    const table = () => ({
      findMany: jest.fn().mockResolvedValue(['rows']),
      findFirst: jest.fn().mockResolvedValue(null),
      count: jest.fn().mockResolvedValue(0),
      aggregate: jest.fn().mockResolvedValue({ _sum: { amount: null } }),
    });
    prisma = {
      order: table(),
      subscription: table(),
      entitlement: table(),
      product: table(),
      affiliate: table(),
      referral: table(),
      affiliateCommission: table(),
      service: table(),
      promoCode: table(),
    };
    funnel = {
      getFunnelMetrics: jest.fn().mockResolvedValue('metrics'),
      getAbandonedCheckouts: jest.fn().mockResolvedValue('abandoned'),
    };
    promo = { validatePromoCode: jest.fn().mockResolvedValue('promo') };
    search = {
      semanticSearchProducts: jest.fn().mockResolvedValue('found'),
      fuzzySearchOrders: jest.fn().mockResolvedValue('fuzzy'),
    };
    recs = { getNextBestOffers: jest.fn().mockResolvedValue('offers') };
    registry = {
      has: jest.fn().mockReturnValue(false),
      get: jest.fn(),
      toolsForRoles: jest.fn((roles: string[]) => [{ name: `action_for_${roles.join('+')}` }]),
    };
    actions = { propose: jest.fn() };
    service = new AssistantService(
      prisma,
      {} as any,
      funnel,
      promo,
      search,
      recs,
      registry,
      actions,
      {} as any,
      {} as any,
    );
  });

  const run = (name: string, args: any = {}, roles: string[] = []) =>
    service.executeTool(name, args, 'user-1', roles, ctx);

  describe('what a role is offered', () => {
    const digest = (tools: unknown) =>
      createHash('sha256').update(JSON.stringify(tools)).digest('hex');

    it('a person gets the eight read tools and their actions', () => {
      const tools = service.buildTools(['user']);
      expect(tools.map((t: any) => t.name)).toEqual([...USER_TOOLS, 'action_for_user']);
      expect(registry.toolsForRoles).toHaveBeenCalledWith(['user']);
      expect(digest(tools.slice(0, 8))).toBe(
        '652a1c25bea6b169846570b1c1e9d29d2b347c72afafe675da9d69c757f8818b',
      );
    });

    it('an admin gets the admin tools after them', () => {
      const tools = service.buildTools(['admin']);
      expect(tools.map((t: any) => t.name)).toEqual([
        ...USER_TOOLS,
        ...ADMIN_TOOLS,
        'action_for_admin',
      ]);
      expect(digest(tools.slice(0, 14))).toBe(
        'e8e8d0ee68c3ab6da4aecdd86cedc221b62eb6624a3600fe27c03f16075bd5db',
      );
    });

    it('each call builds its own list', () => {
      expect(service.buildTools([])).not.toBe(service.buildTools([]));
      expect(service.buildTools([])[0]).not.toBe(service.buildTools([])[0]);
    });
  });

  describe('a person’s tools read that person’s rows', () => {
    it('get_my_orders, with and without a status', async () => {
      await expect(
        run('get_my_orders', { status: 'paid', userId: 'someone-else' }),
      ).resolves.toEqual(['rows']);
      await run('get_my_orders');
      expect(prisma.order.findMany.mock.calls).toEqual([
        [
          {
            where: { userId: 'user-1', status: 'paid' },
            include: { price: { include: { product: true } } },
            take: 20,
            orderBy: { createdAt: 'desc' },
          },
        ],
        [
          {
            where: { userId: 'user-1' },
            include: { price: { include: { product: true } } },
            take: 20,
            orderBy: { createdAt: 'desc' },
          },
        ],
      ]);
    });

    it('get_my_subscriptions and get_my_entitlements', async () => {
      await run('get_my_subscriptions', { userId: 'someone-else' });
      await run('get_my_entitlements', { userId: 'someone-else' });
      expect(prisma.subscription.findMany).toHaveBeenCalledWith({
        where: { userId: 'user-1' },
        include: { price: { include: { product: true } } },
      });
      expect(prisma.entitlement.findMany).toHaveBeenCalledWith({
        where: { userId: 'user-1', status: 'active' },
      });
    });

    it('get_my_referral_stats without an affiliate account', async () => {
      await expect(run('get_my_referral_stats')).resolves.toEqual({
        affiliate: null,
        referralCount: 0,
        totalCommissions: 0,
      });
      expect(prisma.affiliate.findFirst).toHaveBeenCalledWith({ where: { userId: 'user-1' } });
      expect(prisma.referral.count).not.toHaveBeenCalled();
    });

    it('get_my_referral_stats with one', async () => {
      const affiliate = { id: 'aff-1' };
      prisma.affiliate.findFirst.mockResolvedValue(affiliate);
      prisma.referral.count.mockResolvedValue(4);
      prisma.affiliateCommission.aggregate.mockResolvedValue({ _sum: { amount: 12.5 } });

      await expect(run('get_my_referral_stats')).resolves.toEqual({
        affiliate,
        referralCount: 4,
        totalCommissions: 12.5,
      });
      expect(prisma.referral.count).toHaveBeenCalledWith({ where: { affiliateId: 'aff-1' } });
      expect(prisma.affiliateCommission.aggregate).toHaveBeenCalledWith({
        where: { affiliateId: 'aff-1' },
        _sum: { amount: true },
      });
    });

    it('validate_promo_code, recommend_products and search_catalog pass the caller', async () => {
      await expect(run('validate_promo_code', { code: 'X', priceId: 'p1' })).resolves.toBe('promo');
      await expect(run('recommend_products', { limit: 2 })).resolves.toBe('offers');
      await expect(run('search_catalog', { query: 'video', limit: 3 })).resolves.toBe('found');
      expect(promo.validatePromoCode).toHaveBeenCalledWith('X', 'p1', 'user-1');
      expect(recs.getNextBestOffers).toHaveBeenCalledWith('user-1', {
        surface: 'assistant',
        limit: 2,
      });
      expect(search.semanticSearchProducts).toHaveBeenCalledWith('video', { limit: 3 });
    });

    it('get_catalog reads active products, of one service when asked', async () => {
      await run('get_catalog');
      await run('get_catalog', { serviceId: 'svc-1' });
      const include = { prices: { where: { isActive: true } }, service: true };
      expect(prisma.product.findMany.mock.calls).toEqual([
        [{ where: { isActive: true }, include }],
        [{ where: { isActive: true, serviceId: 'svc-1' }, include }],
      ]);
    });
  });

  describe('admin tools', () => {
    it.each(ADMIN_TOOLS)('%s refuses anyone but an admin and reads nothing', async (name) => {
      await expect(run(name, { query: 'x' }, ['user'])).rejects.toThrow('Admin access required');
      for (const table of Object.values<any>(prisma)) {
        for (const fn of Object.values<any>(table)) expect(fn).not.toHaveBeenCalled();
      }
      expect(funnel.getFunnelMetrics).not.toHaveBeenCalled();
      expect(funnel.getAbandonedCheckouts).not.toHaveBeenCalled();
      expect(search.fuzzySearchOrders).not.toHaveBeenCalled();
    });

    it('get_admin_stats', async () => {
      prisma.order.count.mockResolvedValue(10);
      prisma.order.aggregate.mockResolvedValue({ _sum: { amount: 990 } });
      prisma.subscription.count.mockResolvedValue(3);
      prisma.affiliate.count.mockResolvedValue(2);

      await expect(run('get_admin_stats', {}, ['admin'])).resolves.toEqual({
        totalOrders: 10,
        revenue: 990,
        activeSubscriptions: 3,
        totalAffiliates: 2,
      });
      expect(prisma.order.aggregate).toHaveBeenCalledWith({
        where: { status: 'paid' },
        _sum: { amount: true },
      });
      expect(prisma.subscription.count).toHaveBeenCalledWith({ where: { status: 'active' } });
    });

    it('get_admin_stats answers zero revenue when nothing is paid', async () => {
      await expect(run('get_admin_stats', {}, ['admin'])).resolves.toMatchObject({ revenue: 0 });
    });

    it('search_orders with a query searches by text', async () => {
      await expect(
        run('search_orders', { query: 'pro', status: 'paid', page: 2, limit: 5 }, ['admin']),
      ).resolves.toBe('fuzzy');
      expect(search.fuzzySearchOrders).toHaveBeenCalledWith('pro', { page: 2, limit: 5 });
      expect(prisma.order.findMany).not.toHaveBeenCalled();
    });

    it('search_orders without one filters and pages', async () => {
      prisma.order.count.mockResolvedValue(41);
      await expect(
        run('search_orders', { status: 'paid', userId: 'u9', page: 3, limit: 10 }, ['admin']),
      ).resolves.toEqual({ items: ['rows'], total: 41, page: 3, limit: 10 });
      expect(prisma.order.findMany).toHaveBeenCalledWith({
        where: { status: 'paid', userId: 'u9' },
        include: { price: { include: { product: true } } },
        take: 10,
        skip: 20,
        orderBy: { createdAt: 'desc' },
      });
      expect(prisma.order.count).toHaveBeenCalledWith({ where: { status: 'paid', userId: 'u9' } });

      await expect(run('search_orders', {}, ['admin'])).resolves.toMatchObject({
        page: 1,
        limit: 20,
      });
      expect(prisma.order.findMany.mock.calls[1][0]).toMatchObject({
        where: {},
        take: 20,
        skip: 0,
      });
    });

    it('get_funnel_metrics looks back the days asked for', async () => {
      jest.spyOn(Date, 'now').mockReturnValue(10 * 86400000);
      await expect(
        run('get_funnel_metrics', { serviceId: 'svc-1', days: 7 }, ['admin']),
      ).resolves.toBe('metrics');
      await run('get_funnel_metrics', {}, ['admin']);
      jest.restoreAllMocks();
      expect(funnel.getFunnelMetrics.mock.calls).toEqual([
        [{ serviceId: 'svc-1', from: new Date(3 * 86400000) }],
        [{}],
      ]);
    });

    it('get_abandoned_checkouts, get_services and get_promo_codes', async () => {
      await expect(run('get_abandoned_checkouts', { page: 2, limit: 5 }, ['admin'])).resolves.toBe(
        'abandoned',
      );
      await run('get_services', {}, ['admin']);
      await run('get_promo_codes', {}, ['admin']);
      expect(funnel.getAbandonedCheckouts).toHaveBeenCalledWith({ page: 2, limit: 5 });
      expect(prisma.service.findMany).toHaveBeenCalledWith({
        where: { isActive: true },
        select: { id: true, code: true, name: true, isActive: true, createdAt: true },
      });
      expect(prisma.promoCode.findMany).toHaveBeenCalledWith({
        include: { _count: { select: { usages: true } } },
      });
    });
  });

  it('a tool nobody defined is an error', async () => {
    await expect(run('drop_tables', {}, ['admin'])).rejects.toThrow('Unknown tool: drop_tables');
  });

  describe('an action tool', () => {
    const proposed = {
      id: 'act-1',
      toolName: 'refund_order',
      summary: 'Refund order o1',
      params: { orderId: 'o1' },
      status: 'pending',
      expiresAt: new Date('2026-01-01T00:00:00Z'),
      internal: 'not shown',
    };

    beforeEach(() => {
      registry.has.mockReturnValue(true);
      actions.propose.mockResolvedValue(proposed);
    });

    it('only proposes, for the caller, and says it was not executed', async () => {
      registry.get.mockReturnValue({ scope: 'user' });
      await expect(run('refund_order', { orderId: 'o1', userId: 'someone-else' })).resolves.toEqual(
        {
          pendingAction: {
            id: 'act-1',
            toolName: 'refund_order',
            summary: 'Refund order o1',
            params: { orderId: 'o1' },
            status: 'pending',
            expiresAt: proposed.expiresAt,
          },
          note: 'Awaiting user confirmation via UI button. Not executed.',
        },
      );
      expect(actions.propose).toHaveBeenCalledWith({
        toolName: 'refund_order',
        rawParams: { orderId: 'o1', userId: 'someone-else' },
        conversationId: 'conv-1',
        userId: 'user-1',
        toolUseId: 'tu-1',
      });
    });

    it('of admin scope is refused to anyone else before anything is proposed', async () => {
      registry.get.mockReturnValue({ scope: 'admin' });
      await expect(run('refund_order', {}, ['user'])).rejects.toThrow('Admin access required');
      expect(actions.propose).not.toHaveBeenCalled();

      await expect(run('refund_order', {}, ['admin'])).resolves.toMatchObject({
        pendingAction: { id: 'act-1' },
      });
    });

    it('takes a name that is also a read tool: the registry is asked first', async () => {
      registry.get.mockReturnValue({ scope: 'user' });
      await run('get_my_orders');
      expect(actions.propose).toHaveBeenCalled();
      expect(prisma.order.findMany).not.toHaveBeenCalled();
    });
  });

  describe('the messages sent to the model', () => {
    const build = (history: Array<{ role: string; content: string }>, current: string) =>
      service.buildMessages(history, current);

    it('history ending in the current message is passed as it is', () => {
      expect(
        build(
          [
            { role: 'user', content: 'hi' },
            { role: 'assistant', content: 'hello' },
            { role: 'user', content: 'orders?' },
          ],
          'orders?',
        ),
      ).toEqual([
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'hello' },
        { role: 'user', content: 'orders?' },
      ]);
    });

    it('an action outcome is a user-turn note, merged with the turn beside it', () => {
      expect(
        build(
          [
            { role: 'user', content: 'cancel it' },
            { role: 'assistant', content: 'proposed' },
            { role: 'tool', content: 'cancelled' },
            { role: 'user', content: 'thanks' },
          ],
          'thanks',
        ),
      ).toEqual([
        { role: 'user', content: 'cancel it' },
        { role: 'assistant', content: 'proposed' },
        { role: 'user', content: 'thanks' },
      ]);
      expect(
        build(
          [
            { role: 'user', content: 'cancel it' },
            { role: 'assistant', content: 'proposed' },
            { role: 'tool', content: 'cancelled' },
            { role: 'assistant', content: 'done' },
          ],
          'next',
        ),
      ).toEqual([
        { role: 'user', content: 'cancel it' },
        { role: 'assistant', content: 'proposed' },
        { role: 'user', content: '[action update] cancelled' },
        { role: 'assistant', content: 'done' },
        { role: 'user', content: 'next' },
      ]);
    });

    it('a role it does not know is dropped, and the list starts with a user turn', () => {
      expect(
        build(
          [
            { role: 'system', content: 'ignored' },
            { role: 'assistant', content: 'orphan' },
            { role: 'assistant', content: 'second' },
          ],
          'hello',
        ),
      ).toEqual([{ role: 'user', content: 'hello' }]);
    });

    it('a last user turn that is not the current message is replaced by it', () => {
      expect(build([{ role: 'user', content: 'old' }], 'new')).toEqual([
        { role: 'user', content: 'new' },
      ]);
      expect(build([], 'first')).toEqual([{ role: 'user', content: 'first' }]);
    });
  });
});

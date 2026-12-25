import { McpToolsService, McpCaller } from '../src/mcp/mcp-tools.service';

/**
 * The MCP surface is the same billing service, spoken to an agent.
 *
 * Two things matter more here than in the REST API. An agent will happily pass
 * a `user_id` it read somewhere, so the identity rule has to hold against
 * arguments rather than trust them. And an agent retries on its own — a
 * timeout, a model that calls a tool twice — so a charge without an
 * idempotency key is a charge that happens twice.
 */
describe('MCP tools', () => {
  const build = (overrides: any = {}) => {
    const credits = {
      getBalance: jest.fn().mockResolvedValue({ balance: 40, totalGranted: 100, totalUsed: 60 }),
      getUserBalances: jest.fn().mockResolvedValue([
        { serviceId: null, balance: 10, totalGranted: 10, totalUsed: 0 },
        { serviceId: 'svc-a', balance: 40, totalGranted: 100, totalUsed: 60 },
      ]),
      consume: jest.fn().mockResolvedValue({ success: true, remainingBalance: 35 }),
      chargeByKey: jest.fn().mockResolvedValue(null),
      ...overrides.credits,
    };
    const entitlements = {
      getUserEntitlementsByUserId: jest.fn().mockResolvedValue([
        { key: 'access.pro', status: 'active', source: 'subscription', expiresAt: null },
        { key: 'access.legacy', status: 'revoked', source: 'order', expiresAt: null },
      ]),
      ...overrides.entitlements,
    };
    const catalog = {
      getProducts: jest.fn().mockResolvedValue([{ code: 'pro' }]),
      getPrices: jest.fn().mockResolvedValue([{ code: 'pro-monthly' }]),
    };
    const checkout = {
      createSession: jest
        .fn()
        .mockResolvedValue({ sessionId: 'order-1', checkoutUrl: 'https://app/checkout/order-1' }),
    };
    const subscriptions = { getUserSubscriptions: jest.fn().mockResolvedValue([]) };

    const service = new McpToolsService(
      credits as any,
      entitlements as any,
      catalog as any,
      checkout as any,
      subscriptions as any,
    );
    return { service, credits, entitlements, catalog, checkout, subscriptions };
  };

  const asUser: McpCaller = { userId: 'user-1', isService: false, roles: [] };
  const asService: McpCaller = {
    userId: 'service:svc-a',
    isService: true,
    serviceId: 'svc-a',
    roles: [],
  };

  const structured = (result: any) => result.structuredContent;

  describe('who the work is done for', () => {
    it('ignores a user_id a user token tries to pass', async () => {
      const { service, entitlements } = build();

      const result = await service.call(
        'check_entitlement',
        { key: 'access.pro', user_id: 'somebody-else' },
        asUser,
      );

      expect(entitlements.getUserEntitlementsByUserId).toHaveBeenCalledWith('user-1', undefined);
      expect(structured(result).user_id).toBe('user-1');
    });

    it('requires a service key to name the customer', async () => {
      const { service } = build();

      const result: any = await service.call('check_entitlement', { key: 'access.pro' }, asService);

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/user_id is required/);
    });

    it('scopes a service to its own entitlements', async () => {
      const { service, entitlements } = build();

      await service.call('list_entitlements', { user_id: 'user-1' }, asService);

      expect(entitlements.getUserEntitlementsByUserId).toHaveBeenCalledWith('user-1', 'svc-a');
    });
  });

  describe('check_entitlement', () => {
    it('answers granted for one that is active', async () => {
      const { service } = build();
      const result = await service.call('check_entitlement', { key: 'access.pro' }, asUser);

      expect(structured(result)).toMatchObject({ granted: true, key: 'access.pro' });
    });

    it('answers not-granted rather than failing, so the agent can offer to sell', async () => {
      const { service } = build();
      const result: any = await service.call('check_entitlement', { key: 'access.team' }, asUser);

      expect(result.isError).toBeUndefined();
      expect(structured(result).granted).toBe(false);
    });

    it('does not count a revoked entitlement', async () => {
      const { service } = build();
      const result = await service.call('check_entitlement', { key: 'access.legacy' }, asUser);

      expect(structured(result).granted).toBe(false);
    });
  });

  describe('consume_credits', () => {
    it('passes the idempotency key on, kept apart per service, so a retry charges once', async () => {
      const { service, credits } = build();
      const call = () =>
        service.call(
          'consume_credits',
          { user_id: 'user-1', amount: 5, idempotency_key: 'call-42' },
          asService,
        );
      await call();
      await call();

      expect(credits.chargeByKey).toHaveBeenCalledWith('user-1', 'call-42', {
        serviceId: 'svc-a',
      });
      for (const [sent] of credits.consume.mock.calls) {
        expect(sent).toMatchObject({
          userId: 'user-1',
          amount: 5,
          serviceId: 'svc-a',
          idempotencyKey: 'tool:svc-a:call-42',
        });
      }
    });

    it('answers a retry of a charge made under the bare key, on the same balance', async () => {
      const { service, credits } = build({
        credits: {
          chargeByKey: jest
            .fn()
            .mockResolvedValue({ metadata: {}, createdAt: new Date(), amount: 5 }),
        },
      });
      await service.call(
        'consume_credits',
        { user_id: 'user-1', amount: 5, idempotency_key: 'call-42' },
        asService,
      );
      expect(credits.consume).toHaveBeenCalledWith(
        expect.objectContaining({ idempotencyKey: 'call-42' }),
      );
    });

    it('reports a key that paid for another charge as a refusal', async () => {
      const { service } = build({
        credits: {
          consume: jest.fn().mockResolvedValue({
            success: false,
            remainingBalance: 35,
            error: 'This idempotency key was already used for a different charge',
            conflict: true,
          }),
        },
      });
      const out: any = await service.call(
        'consume_credits',
        { user_id: 'user-1', amount: 7, idempotency_key: 'call-42' },
        asService,
      );
      expect(JSON.stringify(out)).toContain('already used for a different charge');
      expect(JSON.stringify(out)).toContain('"success":false');
    });

    it('reports an empty balance as a result, not an error', async () => {
      const { service } = build({
        credits: {
          consume: jest.fn().mockResolvedValue({
            success: false,
            remainingBalance: 0,
            error: 'Insufficient credits',
          }),
        },
      });

      const result: any = await service.call(
        'consume_credits',
        { user_id: 'user-1', amount: 5 },
        asService,
      );

      expect(result.isError).toBeUndefined();
      expect(structured(result)).toMatchObject({ success: false, error: 'Insufficient credits' });
    });
  });

  describe('failures', () => {
    it('comes back as tool content the model can read, not a protocol error', async () => {
      const { service } = build({
        entitlements: {
          getUserEntitlementsByUserId: jest.fn().mockRejectedValue(new Error('database is away')),
        },
      });

      const result: any = await service.call('check_entitlement', { key: 'access.pro' }, asUser);

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toBe('database is away');
    });

    it('says so for a tool that does not exist', async () => {
      const { service } = build();
      const result: any = await service.call('drop_database', {}, asUser);

      expect(result.isError).toBe(true);
      expect(result.content[0].text).toMatch(/No such tool/);
    });
  });

  describe('the tool list itself', () => {
    it('marks reads as read-only and writes as not', async () => {
      const { service } = build();
      const byName = Object.fromEntries(service.list().map((t) => [t.name, t]));

      expect(byName.check_entitlement.readOnly).toBe(true);
      expect(byName.get_credit_balance.readOnly).toBe(true);
      expect(byName.consume_credits.readOnly).toBe(false);
      expect(byName.create_checkout_session.readOnly).toBe(false);
    });

    it('describes every tool, because the description is the whole interface', async () => {
      const { service } = build();
      for (const tool of service.list()) {
        expect(tool.description.length).toBeGreaterThan(30);
        expect(tool.title).toBeTruthy();
      }
    });
  });

  describe('create_checkout_session', () => {
    it('sells only the calling service’s catalogue', async () => {
      const { service, checkout } = build();

      await service.call(
        'create_checkout_session',
        {
          user_id: 'user-1',
          price_code: 'pro-monthly',
          mode: 'SUBSCRIPTION',
          idempotency_key: 'k',
        },
        asService,
      );

      expect(checkout.createSession).toHaveBeenCalledWith(
        'user-1',
        expect.objectContaining({ priceCode: 'pro-monthly', mode: 'SUBSCRIPTION' }),
        'k',
        undefined,
        'svc-a',
      );
    });
  });

  describe('what a person is offered', () => {
    // A person's own client (Claude's connector) reads their account and gets
    // checkout links; charging credits stays a product module's step.
    it('lists everything but the service-only charging tool', () => {
      const { service } = build();
      const names = service.listFor(asUser).map((t) => t.name);
      expect(names).not.toContain('consume_credits');
      expect(names).toEqual(
        expect.arrayContaining([
          'check_entitlement',
          'get_credit_balance',
          'create_checkout_session',
        ]),
      );
      expect(service.listFor(asService).map((t) => t.name)).toContain('consume_credits');
    });

    it('refuses the charging tool to a person who calls it by name', async () => {
      const { service, credits } = build();
      const result: any = await service.call(
        'consume_credits',
        { amount: 5, idempotency_key: 'x' },
        asUser,
      );
      expect(result.isError).toBe(true);
      expect(credits.consume).not.toHaveBeenCalled();
    });

    it('describes tools without telling the model what to do or naming other tools', () => {
      const { service } = build();
      const tools = service.list();
      const names = tools.map((t) => t.name);
      for (const tool of tools) {
        for (const other of names) {
          if (other !== tool.name)
            expect(`${tool.name}: ${tool.description}`).not.toMatch(new RegExp(`\\b${other}\\b`));
        }
        expect(tool.description).not.toMatch(
          /\b(call this|use this|you should|you must|before doing)\b/i,
        );
      }
    });
  });
});

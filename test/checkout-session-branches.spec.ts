import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  UnauthorizedException,
} from '@nestjs/common';
import { CheckoutService } from '../src/checkout/checkout.service';

/**
 * Branches of CheckoutService that no suite reached before the service was
 * split into parts: the referral on a new session, a session the risk check
 * blocks, the rail chosen when the buyer names none, a live attempt the rail
 * asks to replace, two requests that record an attempt at once, a rail whose
 * buyer picks a method first, and a provider that does not answer. Written
 * against the service as it was, so the split is held to the same answers.
 */
describe('checkout session: branches', () => {
  const decimal = (v: number) =>
    Object.assign(Object.create(null), { valueOf: () => v, toString: () => String(v) });

  const product = {
    id: 'prod-1',
    code: 'pack',
    name: 'Pack',
    type: 'one_time',
    isActive: true,
    serviceId: 'svc-1',
    metadata: {},
  };
  const price = {
    id: 'price-1',
    code: 'pack-usd',
    amount: decimal(1000),
    currency: 'USD',
    interval: null,
    productId: 'prod-1',
    product,
  };
  const order = () => ({
    id: 'order-1',
    userId: 'user-1',
    priceId: 'price-1',
    mode: 'PAYMENT',
    status: 'created',
    amount: decimal(1000),
    currency: 'USD',
    externalId: 'order_x',
    metadata: { successUrl: 'https://ok.test', errorUrl: 'https://err.test' },
    price,
  });

  /** What each of the service's lookups of a payment intent answers. */
  let intents: {
    other: any;
    live: any;
    same: any;
    lockedLive: any;
    winner: any;
    latest: any;
  };
  let prisma: any;
  let catalog: any;
  let orchestrator: any;
  let affiliates: any;
  let promoCodes: any;
  let funnel: any;
  let risk: any;
  let adapter: any;
  let service: CheckoutService;

  const build = (withRisk = false) =>
    new CheckoutService(
      prisma,
      catalog,
      orchestrator,
      affiliates,
      promoCodes,
      funnel,
      { get: jest.fn().mockReturnValue('https://billing.test') } as any,
      { client: null } as any,
      withRisk ? risk : undefined,
    );

  beforeEach(() => {
    intents = { other: null, live: null, same: null, lockedLive: null, winner: null, latest: null };
    prisma = {
      $transaction: jest.fn((cb: any) => cb(prisma)),
      $executeRaw: jest.fn(),
      $queryRaw: jest.fn(),
      order: {
        create: jest.fn().mockImplementation(async () => order()),
        findUnique: jest.fn().mockImplementation(async () => order()),
        update: jest.fn(),
      },
      paymentProvider: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue({ code: 'STRIPE' }),
        findUnique: jest.fn().mockResolvedValue(null),
      },
      paymentIntent: {
        create: jest.fn().mockImplementation(async ({ data }: any) => ({ id: 'pi-new', ...data })),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findFirst: jest.fn().mockImplementation(async (args: any) => {
          const where = args.where ?? {};
          if (where.rail && typeof where.rail === 'object') return intents.other;
          if (where.OR) return intents.live;
          if (args.select?.snapshot) return intents.lockedLive;
          if (args.select) return intents.same;
          if (where.rail) return intents.winner;
          return intents.latest;
        }),
      },
      userContact: { findUnique: jest.fn().mockResolvedValue({ email: 'kept@example.test' }) },
    };
    catalog = { getPriceByCode: jest.fn().mockResolvedValue(price) };
    adapter = {
      createPaymentIntent: jest.fn().mockResolvedValue({
        providerIntentId: 'prov-1',
        checkoutUrl: 'https://pay.test/1',
        metadata: {},
      }),
      releaseIntent: jest.fn(),
    };
    orchestrator = {
      applyStateTransition: jest.fn(),
      getAdapter: jest.fn().mockReturnValue(adapter),
      syncIntentWithProvider: jest.fn(),
    };
    affiliates = {
      getAffiliateByCode: jest.fn().mockResolvedValue(null),
      trackReferral: jest.fn(),
    };
    promoCodes = { validatePromoCode: jest.fn() };
    funnel = { track: jest.fn() };
    risk = { assessCheckout: jest.fn().mockResolvedValue({ status: 'ok' }) };
    service = build();
    jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);
    jest.spyOn((service as any).logger, 'log').mockImplementation(() => undefined);
  });

  describe('a referral code on a new session', () => {
    it('is recorded for the affiliate it names', async () => {
      affiliates.getAffiliateByCode.mockResolvedValue({ id: 'aff-1', userId: 'someone-else' });
      await service.createSession('user-1', { priceCode: 'pack-usd', referralCode: 'REF1' } as any);
      expect(affiliates.trackReferral).toHaveBeenCalledWith('aff-1', 'user-1', 'REF1');
    });

    it("is not recorded when it is the buyer's own", async () => {
      affiliates.getAffiliateByCode.mockResolvedValue({ id: 'aff-1', userId: 'user-1' });
      await service.createSession('user-1', { priceCode: 'pack-usd', referralCode: 'REF1' } as any);
      expect(affiliates.trackReferral).not.toHaveBeenCalled();
    });

    it('does not stop the session when recording it fails', async () => {
      affiliates.getAffiliateByCode.mockResolvedValue({ id: 'aff-1', userId: 'someone-else' });
      affiliates.trackReferral.mockRejectedValue(new Error('already referred'));
      const session = await service.createSession('user-1', {
        priceCode: 'pack-usd',
        referralCode: 'REF1',
      } as any);
      expect(session.sessionId).toBe('order-1');
    });
  });

  describe('the risk check on a new session', () => {
    it('fails the order and refuses when it blocks', async () => {
      service = build(true);
      risk.assessCheckout.mockResolvedValue({ status: 'blocked' });
      await expect(
        service.createSession('user-1', { priceCode: 'pack-usd' } as any, undefined, '203.0.113.9'),
      ).rejects.toThrow(
        new BadRequestException('This order cannot be processed. Please contact support.'),
      );
      expect(risk.assessCheckout).toHaveBeenCalledWith(expect.objectContaining({ id: 'order-1' }), {
        ip: '203.0.113.9',
      });
      expect(prisma.order.update).toHaveBeenCalledWith({
        where: { id: 'order-1' },
        data: {
          status: 'failed',
          metadata: expect.objectContaining({ riskBlocked: true, successUrl: 'https://ok.test' }),
        },
      });
      expect(funnel.track).not.toHaveBeenCalled();
    });

    it('does not stop the session when it throws', async () => {
      service = build(true);
      jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);
      risk.assessCheckout.mockRejectedValue(new Error('scoring down'));
      const session = await service.createSession('user-1', { priceCode: 'pack-usd' } as any);
      expect(session.sessionId).toBe('order-1');
      expect(prisma.order.update).not.toHaveBeenCalled();
    });
  });

  describe('paying', () => {
    it('uses the first active provider when the buyer names no rail', async () => {
      const paid = await service.paySession('order-1', 'user-1', {});
      expect(prisma.paymentProvider.findFirst).toHaveBeenCalledWith({ where: { isActive: true } });
      expect(orchestrator.getAdapter).toHaveBeenCalledWith('STRIPE');
      expect(paid).toEqual({ checkoutUrl: 'https://pay.test/1', paymentIntentId: 'pi-new' });
      expect(prisma.paymentIntent.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          orderId: 'order-1',
          rail: 'STRIPE',
          status: 'created',
          providerIntentId: 'prov-1',
        }),
      });
    });

    it('is refused when no provider is active', async () => {
      prisma.paymentProvider.findFirst.mockResolvedValue(null);
      await expect(service.paySession('order-1', 'user-1', {})).rejects.toThrow(
        new BadRequestException('No payment providers are configured.'),
      );
    });

    it('is refused when the rail has no adapter, before any attempt is recorded', async () => {
      orchestrator.getAdapter.mockImplementation(() => {
        throw new Error('no adapter');
      });
      await expect(service.paySession('order-1', 'user-1', { rail: 'GONE' })).rejects.toThrow(
        new BadRequestException(
          'Payment provider GONE is not available. Please select another payment method.',
        ),
      );
      expect(prisma.paymentIntent.create).not.toHaveBeenCalled();
    });

    it("sends the buyer's last known e-mail to the rail when the token has none", async () => {
      await service.paySession('order-1', 'user-1', { rail: 'STRIPE' });
      expect(adapter.createPaymentIntent).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: expect.objectContaining({
            buyerEmail: 'kept@example.test',
            order_id: 'order-1',
            returnUrl: 'https://billing.test/orders',
            checkoutReturnUrl: 'https://billing.test/checkout/order-1',
          }),
        }),
      );
    });

    it('closes a live attempt the rail asks to replace, then opens a new one', async () => {
      intents.live = { id: 'pi-old', status: 'created', supersededAt: null, checkoutUrl: 'u' };
      adapter.replaceLiveIntent = jest.fn().mockResolvedValue(true);
      const paid = await service.paySession('order-1', 'user-1', { rail: 'CRYPTO' });
      expect(adapter.releaseIntent).toHaveBeenCalledWith(intents.live);
      expect(prisma.paymentIntent.updateMany).toHaveBeenCalledWith({
        where: { id: 'pi-old', status: 'created' },
        data: { status: 'expired' },
      });
      expect(adapter.createPaymentIntent).toHaveBeenCalled();
      expect(paid.paymentIntentId).toBe('pi-new');
    });

    it('gives back the attempt of a request that recorded one first', async () => {
      prisma.paymentIntent.create.mockRejectedValue({ code: 'P2002' });
      intents.winner = {
        id: 'pi-winner',
        checkoutUrl: 'https://pay.test/winner',
        status: 'created',
      };
      const paid = await service.paySession('order-1', 'user-1', { rail: 'STRIPE' });
      expect(adapter.releaseIntent).toHaveBeenCalledWith({ providerIntentId: 'prov-1' });
      expect(paid).toEqual({
        checkoutUrl: 'https://pay.test/winner',
        paymentIntentId: 'pi-winner',
      });
    });

    it('answers a conflict when the other request’s attempt is gone again', async () => {
      prisma.paymentIntent.create.mockRejectedValue({ code: 'P2002' });
      await expect(service.paySession('order-1', 'user-1', { rail: 'STRIPE' })).rejects.toThrow(
        new ConflictException(
          'Another payment for this order was just started; reload to continue it',
        ),
      );
      expect(adapter.releaseIntent).toHaveBeenCalledWith({ providerIntentId: 'prov-1' });
    });

    it('releases the provider payment when the order is found being paid on another rail', async () => {
      intents.lockedLive = { id: 'pi-x', rail: 'LAVA', status: 'opened', snapshot: {} };
      await expect(service.paySession('order-1', 'user-1', { rail: 'STRIPE' })).rejects.toThrow(
        new ConflictException('This order is already being paid through LAVA'),
      );
      expect(adapter.releaseIntent).toHaveBeenCalledWith({ providerIntentId: 'prov-1' });
      expect(prisma.paymentIntent.create).not.toHaveBeenCalled();
    });
  });

  describe('switching away from an open attempt', () => {
    beforeEach(() => {
      intents.other = {
        id: 'pi-other',
        rail: 'LAVA',
        status: 'created',
        providerIntentId: 'prov-other',
        snapshot: {},
      };
    });

    it('goes on when the provider cannot be asked', async () => {
      orchestrator.syncIntentWithProvider.mockRejectedValue(new Error('timeout'));
      const paid = await service.paySession('order-1', 'user-1', { rail: 'STRIPE' });
      expect(orchestrator.syncIntentWithProvider).toHaveBeenCalledWith('pi-other');
      expect(paid.paymentIntentId).toBe('pi-new');
    });

    it('is refused with the order’s status when the check closed the order', async () => {
      orchestrator.syncIntentWithProvider.mockResolvedValue({ status: 'failed' });
      prisma.order.findUnique
        .mockImplementationOnce(async () => order())
        .mockImplementationOnce(async () => ({ ...order(), status: 'failed' }));
      await expect(service.paySession('order-1', 'user-1', { rail: 'STRIPE' })).rejects.toThrow(
        new BadRequestException("Order is in 'failed' status and cannot be paid"),
      );
      expect(adapter.createPaymentIntent).not.toHaveBeenCalled();
    });
  });

  describe('reading a session', () => {
    const provider = (code: string) => ({
      code,
      name: code,
      supportedModes: ['PAYMENT'],
      currencies: ['USD'],
      config: { secret: 'never-shown' },
    });

    it('offers a rail whose buyer picks a method only with its options, and never its config', async () => {
      prisma.paymentProvider.findMany.mockResolvedValue([provider('CRYPTO'), provider('EMPTY')]);
      const options = [{ id: 'base-usdc' }];
      orchestrator.getAdapter.mockImplementation((code: string) => ({
        capabilities: () => ({ selectableMethods: true }),
        listMethods: jest.fn().mockResolvedValue(code === 'CRYPTO' ? options : []),
      }));
      const session = await service.getSession('order-1', 'user-1');
      expect(session.paymentMethods).toEqual([
        {
          code: 'CRYPTO',
          name: 'CRYPTO',
          supportedModes: ['PAYMENT'],
          currencies: ['USD'],
          options,
        },
      ]);
    });

    it('shows the payment under way as the rail describes it', async () => {
      intents.latest = { id: 'pi-1', rail: 'CRYPTO', status: 'opened', checkoutUrl: null };
      orchestrator.getAdapter.mockReturnValue({
        describeIntent: jest.fn().mockResolvedValue({ address: '0xabc' }),
      });
      const session = await service.getSession('order-1', 'user-1');
      expect(session.payment).toEqual({ address: '0xabc', rail: 'CRYPTO', intentStatus: 'opened' });
      expect(session.pending).toBeNull();
    });

    it('shows no payment when the rail cannot describe it', async () => {
      intents.latest = { id: 'pi-1', rail: 'CRYPTO', status: 'created', checkoutUrl: 'https://p' };
      orchestrator.getAdapter.mockImplementation(() => {
        throw new Error('no adapter');
      });
      const session = await service.getSession('order-1', 'user-1');
      expect(session.payment).toBeNull();
      expect(session.pending).toEqual({
        rail: 'CRYPTO',
        status: 'created',
        checkoutUrl: 'https://p',
      });
    });
  });

  describe('the checkout page’s short calls', () => {
    it('refresh still answers with the session when the provider does not', async () => {
      intents.latest = { id: 'pi-1', rail: 'STRIPE', status: 'created', providerIntentId: 'p-1' };
      orchestrator.syncIntentWithProvider.mockRejectedValue(new Error('slow'));
      const read = jest.spyOn(service, 'getSession');
      const session = await service.refreshPayment('order-1', 'user-1');
      expect(orchestrator.syncIntentWithProvider).toHaveBeenCalledWith('pi-1');
      expect(read).toHaveBeenCalledWith('order-1', 'user-1');
      expect(session.sessionId).toBe('order-1');
    });

    it('refresh needs a user or the link', async () => {
      await expect(service.refreshPayment('order-1', undefined)).rejects.toThrow(
        UnauthorizedException,
      );
    });

    it('a promo check needs a user or the link, and the order’s own user', async () => {
      await expect(service.validateSessionPromo('order-1', 'CODE', undefined)).rejects.toThrow(
        new UnauthorizedException('Authentication required'),
      );
      await expect(service.validateSessionPromo('order-1', 'CODE', 'user-2')).rejects.toThrow(
        new ForbiddenException('You do not have access to this session'),
      );
      promoCodes.validatePromoCode.mockResolvedValue({ isValid: true });
      await expect(service.validateSessionPromo('order-1', 'CODE', 'user-1')).resolves.toEqual({
        isValid: true,
      });
      expect(promoCodes.validatePromoCode).toHaveBeenCalledWith('CODE', 'price-1', 'user-1');
    });
  });
});

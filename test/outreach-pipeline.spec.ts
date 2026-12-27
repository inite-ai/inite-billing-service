import { OutreachService } from '../src/outreach/outreach.service';

/**
 * The outreach pipeline, held before its parts move out of
 * `outreach.service.ts`: when a queued message is still worth sending, what
 * the generator and the template are told about the order or subscription,
 * what is written when it is sent, and how a sent message gets its outcome.
 * Only the job id had a test.
 */
describe('outreach pipeline', () => {
  let prisma: any;
  let config: Record<string, string | undefined>;
  let notifications: any;
  let contacts: any;
  let funnel: any;
  let generator: any;
  let queue: any;
  let settings: { outreachEnabled: jest.Mock };
  let service: OutreachService;

  const NOW = new Date('2026-03-10T12:00:00Z').getTime();
  const product = { name: 'Pro', service: { name: 'Club' } };
  const message = (over: Record<string, any> = {}) => ({
    id: 'out-1',
    userId: 'user-1',
    trigger: 'abandoned_checkout',
    triggerKey: 'abandoned:o1',
    step: 0,
    orderId: 'o1',
    subscriptionId: null,
    status: 'pending',
    ...over,
  });
  const order = (over: Record<string, any> = {}) => ({
    id: 'o1',
    status: 'created',
    amount: { toString: () => '20.0000' },
    currency: 'USD',
    price: { product },
    ...over,
  });
  const subscription = (over: Record<string, any> = {}) => ({
    id: 's1',
    status: 'past_due',
    cancelAtPeriodEnd: false,
    currentPeriodEnd: new Date('2026-03-07T06:00:00Z'),
    price: { amount: { toString: () => '9.0000' }, currency: 'EUR', interval: 'month', product },
    ...over,
  });

  beforeEach(() => {
    jest.spyOn(Date, 'now').mockReturnValue(NOW);
    prisma = {
      outreachMessage: {
        create: jest.fn().mockResolvedValue({ id: 'out-1' }),
        findUnique: jest.fn().mockResolvedValue(message()),
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
        update: jest.fn().mockResolvedValue({}),
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      },
      order: { findUnique: jest.fn().mockResolvedValue(order()) },
      subscription: { findUnique: jest.fn().mockResolvedValue(subscription()) },
    };
    config = { FRONTEND_URL: 'https://billing.example.com' };
    settings = { outreachEnabled: jest.fn().mockResolvedValue(true) };
    notifications = {
      notify: jest.fn().mockResolvedValue([
        { id: 'n-app', channel: 'in_app' },
        { id: 'n-mail', channel: 'email' },
      ]),
    };
    contacts = { getContact: jest.fn().mockResolvedValue({ locale: 'en' }) };
    funnel = { track: jest.fn().mockResolvedValue(undefined) };
    generator = {
      generate: jest.fn().mockResolvedValue({
        subject: 'Still interested?',
        body: 'Finish here: {{cta_url}} or {{cta_url}}',
        source: 'llm',
        model: 'model-x',
        inputTokens: 11,
        outputTokens: 22,
      }),
    };
    queue = { add: jest.fn().mockResolvedValue(undefined) };
    service = new OutreachService(
      prisma,
      { get: (key: string) => config[key] } as any,
      notifications,
      contacts,
      funnel,
      generator,
      settings as any,
      queue,
    );
  });
  afterEach(() => jest.restoreAllMocks());

  const skipped = (reason: string) => ({
    where: { id: 'out-1' },
    data: { status: 'skipped', skipReason: reason },
  });

  describe('a message that is not sent', () => {
    it('is left alone when it is gone or no longer pending', async () => {
      prisma.outreachMessage.findUnique.mockResolvedValue(null);
      await service.processOne('out-1');
      prisma.outreachMessage.findUnique.mockResolvedValue(message({ status: 'sent' }));
      await service.processOne('out-1');
      expect(prisma.outreachMessage.update).not.toHaveBeenCalled();
      expect(notifications.notify).not.toHaveBeenCalled();
    });

    it('is skipped while outreach is switched off, before anything is read', async () => {
      settings.outreachEnabled.mockResolvedValue(false);
      await service.processOne('out-1');
      expect(prisma.outreachMessage.update).toHaveBeenCalledWith(skipped('kill_switch'));
      expect(prisma.order.findUnique).not.toHaveBeenCalled();
    });

    it('is not switched on by the environment variable the setting replaced', async () => {
      config.OUTREACH_ENABLED = 'true';
      settings.outreachEnabled.mockResolvedValue(false);
      await service.processOne('out-1');
      expect(prisma.outreachMessage.update).toHaveBeenCalledWith(skipped('kill_switch'));
      expect(notifications.notify).not.toHaveBeenCalled();
    });

    it('stays pending, to be retried, when the setting cannot be read', async () => {
      settings.outreachEnabled.mockRejectedValue(new Error('redis down'));
      await expect(service.processOne('out-1')).rejects.toThrow('redis down');
      expect(prisma.outreachMessage.update).not.toHaveBeenCalled();
      expect(notifications.notify).not.toHaveBeenCalled();
    });

    it.each([
      ['abandoned_checkout', { orderId: null }, {}, {}],
      ['abandoned_checkout', {}, { status: 'paid' }, {}],
      ['dunning', { subscriptionId: null }, {}, {}],
      ['dunning', { subscriptionId: 's1' }, {}, { status: 'active' }],
      ['winback', { subscriptionId: null }, {}, {}],
      ['winback', { subscriptionId: 's1' }, {}, { status: 'active', cancelAtPeriodEnd: false }],
      ['winback', { subscriptionId: 's1' }, {}, { status: 'ended', cancelAtPeriodEnd: true }],
      ['winback', { subscriptionId: 's1' }, {}, { status: 'canceled', cancelAtPeriodEnd: true }],
      ['trial_ending', { subscriptionId: null }, {}, {}],
      ['trial_ending', { subscriptionId: 's1' }, {}, { status: 'active' }],
      ['made_up', {}, {}, {}],
    ])('%s %j is skipped as resolved (order %j, subscription %j)', async (trigger, msg, o, s) => {
      prisma.outreachMessage.findUnique.mockResolvedValue(message({ trigger, ...msg }));
      prisma.order.findUnique.mockResolvedValue(order(o));
      prisma.subscription.findUnique.mockResolvedValue(subscription(s));
      await service.processOne('out-1');
      expect(prisma.outreachMessage.update).toHaveBeenCalledWith(skipped('resolved'));
      expect(contacts.getContact).not.toHaveBeenCalled();
    });

    it('a subscription or order that no longer exists is resolved', async () => {
      prisma.order.findUnique.mockResolvedValue(null);
      await service.processOne('out-1');
      prisma.outreachMessage.findUnique.mockResolvedValue(
        message({ trigger: 'winback', subscriptionId: 's1' }),
      );
      prisma.subscription.findUnique.mockResolvedValue(null);
      await service.processOne('out-1');
      expect(prisma.outreachMessage.update.mock.calls).toEqual([
        [skipped('resolved')],
        [skipped('resolved')],
      ]);
    });

    it('a marketing message past the weekly cap is skipped; dunning is not counted', async () => {
      prisma.outreachMessage.count.mockResolvedValue(3);
      await service.processOne('out-1');
      expect(prisma.outreachMessage.count).toHaveBeenCalledWith({
        where: {
          userId: 'user-1',
          status: 'sent',
          sentAt: { gte: new Date(NOW - 7 * 86_400_000) },
        },
      });
      expect(prisma.outreachMessage.update).toHaveBeenCalledWith(skipped('rate_capped'));
      expect(generator.generate).not.toHaveBeenCalled();

      config.OUTREACH_MAX_PER_USER_7D = '4';
      await service.processOne('out-1');
      expect(generator.generate).toHaveBeenCalledTimes(1);

      prisma.outreachMessage.count.mockClear();
      prisma.outreachMessage.findUnique.mockResolvedValue(
        message({ trigger: 'dunning', orderId: null, subscriptionId: 's1' }),
      );
      await service.processOne('out-1');
      expect(prisma.outreachMessage.count).not.toHaveBeenCalled();
      expect(generator.generate).toHaveBeenCalledTimes(2);
    });
  });

  describe('a message that is sent', () => {
    it('an abandoned checkout: the generator gets the order, the body gets the checkout link', async () => {
      await service.processOne('out-1');

      expect(prisma.order.findUnique).toHaveBeenLastCalledWith({
        where: { id: 'o1' },
        include: { price: { include: { product: { include: { service: true } } } } },
      });
      expect(generator.generate).toHaveBeenCalledWith({
        trigger: 'abandoned_checkout',
        locale: 'en',
        productName: 'Pro',
        serviceName: 'Club',
        amount: '20.0000',
        currency: 'USD',
        interval: undefined,
        daysOverdue: undefined,
        periodEnd: undefined,
        ctaLabel: 'Complete payment',
      });
      const url = 'https://billing.example.com/checkout/o1';
      const body = `Finish here: ${url} or ${url}`;
      expect(notifications.notify).toHaveBeenCalledWith({
        userId: 'user-1',
        type: 'abandoned_checkout',
        channels: ['in_app', 'email'],
        title: 'Still interested?',
        body,
        metadata: {
          outreachId: 'out-1',
          triggerKey: 'abandoned:o1',
          locale: 'en',
          ctaUrl: url,
          ctaLabel: 'Complete payment',
        },
      });
      expect(funnel.track).toHaveBeenCalledWith({
        userId: 'user-1',
        eventType: 'follow_up_sent',
        stage: 'churned',
        orderId: 'o1',
        properties: { trigger: 'abandoned_checkout', outreachId: 'out-1' },
      });
      expect(prisma.outreachMessage.update).toHaveBeenCalledWith({
        where: { id: 'out-1' },
        data: {
          status: 'sent',
          sentAt: expect.any(Date),
          locale: 'en',
          subject: 'Still interested?',
          body,
          source: 'llm',
          model: 'model-x',
          inputTokens: 11,
          outputTokens: 22,
          inAppNotificationId: 'n-app',
          emailNotificationId: 'n-mail',
        },
      });
    });

    it('dunning: the subscription’s plan, how many days overdue, the subscriptions link', async () => {
      prisma.outreachMessage.findUnique.mockResolvedValue(
        message({ trigger: 'dunning', orderId: null, subscriptionId: 's1' }),
      );
      contacts.getContact.mockResolvedValue({ locale: 'ru' });
      await service.processOne('out-1');

      expect(generator.generate).toHaveBeenCalledWith({
        trigger: 'dunning',
        locale: 'ru',
        productName: 'Pro',
        serviceName: 'Club',
        amount: '9.0000',
        currency: 'EUR',
        interval: 'month',
        daysOverdue: 3,
        periodEnd: '2026-03-07',
        ctaLabel: 'Обновить оплату',
      });
      expect(notifications.notify.mock.calls[0][0].metadata.ctaUrl).toBe(
        'https://billing.example.com/subscriptions',
      );
      expect(funnel.track.mock.calls[0][0].orderId).toBeUndefined();
    });

    it('with both an order and a subscription the order’s product and amount win', async () => {
      prisma.outreachMessage.findUnique.mockResolvedValue(
        message({ trigger: 'trial_ending', subscriptionId: 's1' }),
      );
      prisma.subscription.findUnique.mockResolvedValue(
        subscription({
          status: 'trialing',
          price: {
            amount: { toString: () => '1' },
            currency: 'BRL',
            interval: 'year',
            product: { name: 'Other' },
          },
        }),
      );
      await service.processOne('out-1');
      expect(generator.generate.mock.calls[0][0]).toMatchObject({
        productName: 'Pro',
        amount: '20.0000',
        currency: 'USD',
        interval: 'year',
        daysOverdue: undefined,
        periodEnd: '2026-03-07',
        ctaLabel: 'Manage subscription',
      });
    });

    it.each([
      [{ locale: 'ru' }, undefined, 'ru'],
      [{ locale: 'pt' }, 'ru', 'en'],
      [null, 'ru', 'ru'],
      [null, undefined, 'en'],
    ])('contact %j with default %s is written to in %s', async (contact, fallback, locale) => {
      contacts.getContact.mockResolvedValue(contact);
      config.OUTREACH_DEFAULT_LOCALE = fallback;
      await service.processOne('out-1');
      expect(generator.generate.mock.calls[0][0].locale).toBe(locale);
    });

    it('falls back to the template when the generator fails', async () => {
      generator.generate.mockRejectedValue(new Error('overloaded'));
      await service.processOne('out-1');

      const sent = prisma.outreachMessage.update.mock.calls[0][0].data;
      expect(sent).toMatchObject({
        status: 'sent',
        source: 'template',
        model: null,
        inputTokens: null,
        outputTokens: null,
      });
      expect(sent.subject).toEqual(expect.any(String));
      expect(sent.body).toContain('"Pro"');
      expect(notifications.notify.mock.calls[0][0].body).toBe(sent.body);
      expect(notifications.notify.mock.calls[0][0].metadata.ctaUrl).toBe(
        'https://billing.example.com/checkout/o1',
      );
      expect(notifications.notify.mock.calls[0][0].title).toBe(sent.subject);
    });

    it('is still marked sent when the funnel event cannot be written or one channel is missing', async () => {
      funnel.track.mockRejectedValue(new Error('db'));
      notifications.notify.mockResolvedValue([{ id: 'n-app', channel: 'in_app' }]);
      await service.processOne('out-1');
      expect(prisma.outreachMessage.update.mock.calls[0][0].data).toMatchObject({
        status: 'sent',
        inAppNotificationId: 'n-app',
        emailNotificationId: null,
      });
    });
  });

  describe('enqueue', () => {
    it('writes the row and queues it once per trigger key', async () => {
      await expect(
        service.enqueue({ trigger: 'dunning', triggerKey: 'dunning:s1:d1', userId: 'user-1' }),
      ).resolves.toBe(true);
      expect(prisma.outreachMessage.create.mock.calls[0][0].data).toEqual({
        userId: 'user-1',
        trigger: 'dunning',
        step: 0,
        triggerKey: 'dunning:s1:d1',
        funnelEventId: null,
        orderId: null,
        subscriptionId: null,
        locale: 'en',
        status: 'pending',
      });
      expect(queue.add).toHaveBeenCalledWith(
        'process',
        { outreachId: 'out-1' },
        { jobId: 'dunning%3As1%3Ad1' },
      );

      prisma.outreachMessage.create.mockRejectedValue({ code: 'P2002' });
      await expect(
        service.enqueue({ trigger: 'dunning', triggerKey: 'dunning:s1:d1', userId: 'user-1' }),
      ).resolves.toBe(false);
      expect(queue.add).toHaveBeenCalledTimes(1);

      prisma.outreachMessage.create.mockRejectedValue(new Error('db'));
      await expect(
        service.enqueue({ trigger: 'dunning', triggerKey: 'k', userId: 'user-1' }),
      ).rejects.toThrow('db');
    });
  });

  describe('the outcome sweep', () => {
    const outcomeOf = async (msg: Record<string, any>, o: any, s: any) => {
      prisma.outreachMessage.findMany.mockResolvedValue([message(msg)]);
      prisma.order.findUnique.mockResolvedValue(o);
      prisma.subscription.findUnique.mockResolvedValue(s);
      prisma.outreachMessage.update.mockClear();
      await service.sweepOutcomes();
      return prisma.outreachMessage.update.mock.calls[0]?.[0].data ?? null;
    };
    const sub = { subscriptionId: 's1', orderId: null };
    const converted = { outcome: 'converted', convertedAt: expect.any(Date) };
    const resolved = { outcome: 'resolved', convertedAt: expect.any(Date) };
    const churned = { outcome: 'churned' };
    const none = { outcome: 'none' };

    it.each([
      ['abandoned_checkout', { orderId: null }, null, null, none],
      ['abandoned_checkout', {}, null, null, none],
      ['abandoned_checkout', {}, { status: 'paid' }, null, converted],
      ['abandoned_checkout', {}, { status: 'failed' }, null, churned],
      ['abandoned_checkout', {}, { status: 'expired' }, null, churned],
      ['abandoned_checkout', {}, { status: 'created' }, null, null],
      ['dunning', { subscriptionId: null }, null, null, none],
      ['dunning', sub, null, null, none],
      ['dunning', sub, null, { status: 'active' }, resolved],
      ['dunning', sub, null, { status: 'ended' }, churned],
      ['dunning', sub, null, { status: 'past_due' }, null],
      ['winback', { subscriptionId: null }, null, null, none],
      ['winback', sub, null, null, none],
      ['winback', sub, null, { status: 'active', cancelAtPeriodEnd: false }, converted],
      ['winback', sub, null, { status: 'trialing', cancelAtPeriodEnd: false }, converted],
      ['winback', sub, null, { status: 'canceled', cancelAtPeriodEnd: true }, churned],
      ['winback', sub, null, { status: 'active', cancelAtPeriodEnd: true }, null],
      ['trial_ending', { subscriptionId: null }, null, null, none],
      ['trial_ending', sub, null, null, none],
      ['trial_ending', sub, null, { status: 'active' }, converted],
      ['trial_ending', sub, null, { status: 'canceled' }, churned],
      ['trial_ending', sub, null, { status: 'trialing' }, null],
      ['made_up', {}, null, null, none],
    ])('%s %j, order %j, subscription %j -> %j', async (trigger, msg, o, s, expected) => {
      await expect(outcomeOf({ trigger, ...msg }, o, s)).resolves.toEqual(expected);
    });

    it('reads sent messages of the last fourteen days and closes older ones as none', async () => {
      prisma.outreachMessage.findMany.mockResolvedValue([
        message({ id: 'a' }),
        message({ id: 'b', trigger: 'made_up' }),
      ]);
      prisma.order.findUnique.mockResolvedValue({ status: 'created' });
      prisma.outreachMessage.updateMany.mockResolvedValue({ count: 4 });

      await expect(service.sweepOutcomes()).resolves.toBe(1);

      const edge = new Date(NOW - 14 * 86_400_000);
      expect(prisma.outreachMessage.findMany).toHaveBeenCalledWith({
        where: { status: 'sent', outcome: null, sentAt: { gte: edge } },
        take: 500,
      });
      expect(prisma.outreachMessage.update).toHaveBeenCalledWith({
        where: { id: 'b' },
        data: { outcome: 'none' },
      });
      expect(prisma.outreachMessage.updateMany).toHaveBeenCalledWith({
        where: { status: 'sent', outcome: null, sentAt: { lt: edge } },
        data: { outcome: 'none' },
      });
    });
  });
});

import { BadRequestException } from '@nestjs/common';
import { HODLE_UNMATCHED_EVENT, HodleAdapter } from '../src/adapters/hodle/hodle.adapter';
import { LavaAdapter } from '../src/adapters/lava/lava.adapter';
import { StripeAdapter } from '../src/adapters/stripe/stripe.adapter';

/**
 * What the Stripe, lava.top and Hodle adapters did on the branches no other
 * suite reached, written down before their code was moved into parts
 * (provider client, invoices, status reading, webhook parsing): the request
 * each sends, the answer each gives and the errors each raises, so the move
 * can be seen to change none of them.
 */
describe('rail adapters, as they were before the split', () => {
  const fetchMock = jest.fn();
  const answer = (body: unknown, status = 200, statusText = 'OK') =>
    Promise.resolve({
      ok: status < 400,
      status,
      statusText,
      json: () => Promise.resolve(body),
      text: () => Promise.resolve(typeof body === 'string' ? body : JSON.stringify(body)),
    });

  beforeEach(() => {
    fetchMock.mockReset();
    (global as any).fetch = fetchMock;
  });

  describe('Stripe', () => {
    const build = (provider: any = { isActive: true, config: { secretKey: 'sk_test' } }) => {
      const prisma: any = {
        paymentProvider: { findUnique: jest.fn().mockResolvedValue(provider) },
      };
      const adapter = new StripeAdapter(prisma);
      jest.spyOn((adapter as any).logger, 'error').mockImplementation(() => undefined);
      return adapter;
    };
    const input = (o: Record<string, any> = {}) => ({
      orderId: 'ord-1',
      amount: 19.99,
      currency: 'USD',
      mode: 'PAYMENT' as const,
      successUrl: 'https://shop.example/ok',
      errorUrl: 'https://shop.example/no',
      ...o,
    });
    const sent = () => {
      const [url, init] = fetchMock.mock.calls[0];
      return { url, init, form: decodeURIComponent(init.body ?? '').split('&') };
    };

    it('opens a payment checkout: the request, form-encoded, and the answer', async () => {
      fetchMock.mockReturnValue(
        answer({
          id: 'cs_1',
          payment_intent: 'pi_1',
          url: 'https://stripe/x',
          expires_at: 1800000000,
        }),
      );
      const result = await build().createPaymentIntent(
        input({ metadata: { productName: 'Pro', customerEmail: 'b@example.com' } }),
      );

      const { url, init, form } = sent();
      expect(url).toBe('https://api.stripe.com/v1/checkout/sessions');
      expect(init.method).toBe('POST');
      expect(init.headers).toEqual({
        Authorization: 'Bearer sk_test',
        'Stripe-Version': '2024-12-18.acacia',
        'Content-Type': 'application/x-www-form-urlencoded',
      });
      expect(form).toEqual([
        'mode=payment',
        'line_items[0][price_data][currency]=usd',
        'line_items[0][price_data][unit_amount]=1999',
        'line_items[0][price_data][product_data][name]=Pro',
        'line_items[0][quantity]=1',
        'metadata[order_id]=ord-1',
        'success_url=https://shop.example/ok',
        'cancel_url=https://shop.example/no',
        'customer_email=b@example.com',
      ]);
      expect(result).toEqual({
        providerIntentId: 'pi_1',
        providerCheckoutId: 'cs_1',
        checkoutUrl: 'https://stripe/x',
        expiresAt: new Date(1800000000 * 1000),
        metadata: { stripe_session_id: 'cs_1', stripe_payment_intent: 'pi_1', order_id: 'ord-1' },
      });
    });

    it('opens a subscription checkout with the interval of the price', async () => {
      fetchMock.mockReturnValue(
        answer({ id: 'cs_2', subscription: 'sub_1', url: 'https://stripe/y' }),
      );
      const result = await build().createPaymentIntent(
        input({
          mode: 'SUBSCRIPTION',
          successUrl: '',
          errorUrl: '',
          metadata: { interval: 'year' },
        }),
      );

      expect(sent().form).toEqual([
        'mode=subscription',
        'line_items[0][price_data][currency]=usd',
        'line_items[0][price_data][unit_amount]=1999',
        'line_items[0][price_data][recurring][interval]=year',
        'line_items[0][price_data][product_data][name]=Subscription',
        'line_items[0][quantity]=1',
        'metadata[order_id]=ord-1',
        'subscription_data[metadata][order_id]=ord-1',
      ]);
      expect(result).toEqual({
        providerIntentId: 'sub_1',
        providerCheckoutId: 'cs_2',
        checkoutUrl: 'https://stripe/y',
        expiresAt: undefined,
        metadata: { stripe_session_id: 'cs_2', stripe_subscription: 'sub_1', order_id: 'ord-1' },
      });
    });

    it("an error of Stripe's API is raised with its status and message", async () => {
      fetchMock.mockReturnValue(
        answer({ error: { message: 'No such price' } }, 400, 'Bad Request'),
      );
      await expect(build().createPaymentIntent(input())).rejects.toThrow(
        'Stripe API error: 400 — No such price',
      );
      fetchMock.mockReturnValue(
        Promise.resolve({
          ok: false,
          status: 502,
          statusText: 'Bad Gateway',
          json: () => Promise.reject(new Error('html')),
        }),
      );
      await expect(build().getIntentStatus('pi_1')).rejects.toThrow(
        'Stripe API error: 502 — Bad Gateway',
      );
    });

    it('an inactive provider is an error before any request', async () => {
      await expect(build({ isActive: false, config: {} }).getIntentStatus('pi_1')).rejects.toThrow(
        'STRIPE payment provider is not configured or inactive',
      );
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('reads a checkout session: totals in major units', async () => {
      const session = { id: 'cs_1', status: 'complete', amount_total: 1999, currency: 'usd' };
      fetchMock.mockReturnValue(answer(session));
      const result = await build().getIntentStatus('cs_1');

      expect(fetchMock.mock.calls[0][0]).toBe('https://api.stripe.com/v1/checkout/sessions/cs_1');
      expect(fetchMock.mock.calls[0][1].method).toBe('GET');
      expect(fetchMock.mock.calls[0][1].body).toBeUndefined();
      expect(result).toEqual({
        status: 'paid',
        metadata: { stripe_status: 'complete' },
        amount: 19.99,
        currency: 'USD',
        providerData: session,
      });
    });

    it.each([
      ['open', 'opened'],
      ['expired', 'expired'],
      ['something_new', 'created'],
    ])('a checkout session that is %s reads as %s', async (status, expected) => {
      fetchMock.mockReturnValue(answer({ id: 'cs_1', status }));
      const result = await build().getIntentStatus('cs_1');
      expect(result).toMatchObject({ status: expected, amount: undefined, currency: undefined });
    });

    it.each([
      ['active', 'paid'],
      ['trialing', 'paid'],
      ['past_due', 'opened'],
      ['canceled', 'failed'],
      ['unpaid', 'failed'],
      ['incomplete', 'opened'],
      ['incomplete_expired', 'expired'],
      ['paused', 'created'],
    ])('a subscription that is %s reads as %s', async (status, expected) => {
      const sub = { id: 'sub_1', status };
      fetchMock.mockReturnValue(answer(sub));
      const result = await build().getIntentStatus('sub_1');

      expect(fetchMock.mock.calls[0][0]).toBe('https://api.stripe.com/v1/subscriptions/sub_1');
      expect(result).toEqual({
        status: expected,
        metadata: { stripe_status: status },
        providerData: sub,
      });
    });

    it.each([
      ['requires_payment_method', 'created'],
      ['requires_confirmation', 'created'],
      ['requires_action', 'opened'],
      ['processing', 'opened'],
      ['canceled', 'failed'],
      ['requires_capture', 'opened'],
    ])('a payment intent that is %s reads as %s', async (status, expected) => {
      fetchMock.mockReturnValue(answer({ id: 'pi_1', status }));
      const result = await build().getIntentStatus('pi_1');
      expect(result).toEqual({
        status: expected,
        metadata: { stripe_status: status },
        amount: undefined,
        currency: undefined,
        providerData: { id: 'pi_1', amount: undefined, currency: undefined, status },
      });
    });

    it('an id of no known kind is an error, and no request is made', async () => {
      await expect(build().getIntentStatus('in_1')).rejects.toThrow(
        'Unknown Stripe ID format: in_1',
      );
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('names the event and the entity of a webhook', async () => {
      const adapter = build();
      const parse = (type: string, object: Record<string, unknown>) =>
        adapter.handleWebhook({ id: 'evt_1', type, data: { object } });

      const paid = {
        id: 'evt_1',
        type: 'payment_intent.succeeded',
        data: { object: { id: 'pi_1' } },
      };
      expect(await adapter.handleWebhook({ body: paid })).toEqual({
        webhookId: 'evt_1',
        eventType: 'payment.paid',
        entityId: 'pi_1',
        rail: 'STRIPE',
        payload: paid,
      });
      expect(
        await parse('checkout.session.completed', { id: 'cs_1', payment_intent: 'pi_9' }),
      ).toMatchObject({ eventType: 'payment.paid', entityId: 'pi_9' });
      expect(await parse('payment_intent.payment_failed', { id: 'pi_2' })).toMatchObject({
        eventType: 'payment.failed',
        entityId: 'pi_2',
      });
      expect(await parse('charge.refunded', { id: 'ch_1', payment_intent: 'pi_3' })).toMatchObject({
        eventType: 'payment.refunded',
        entityId: 'pi_3',
      });
      expect(
        await parse('invoice.payment_succeeded', {
          id: 'in_1',
          subscription: 'sub_1',
          payment_intent: 'pi_4',
        }),
      ).toMatchObject({ eventType: 'subscription.renewed', entityId: 'sub_1' });
      expect(
        await parse('invoice.payment_failed', { id: 'in_2', subscription: 'sub_1' }),
      ).toMatchObject({
        eventType: 'subscription.renewal_failed',
        entityId: 'sub_1',
      });
      expect(await parse('customer.subscription.deleted', { id: 'sub_2' })).toMatchObject({
        eventType: 'subscription.cancelled',
        entityId: 'sub_2',
      });
      expect(await parse('customer.subscription.created', { id: 'sub_3' })).toMatchObject({
        eventType: 'subscription.created',
        entityId: 'sub_3',
      });
      expect(await parse('customer.subscription.updated', { id: 'not-a-sub' })).toMatchObject({
        eventType: 'subscription.updated',
        entityId: '',
      });
      expect(await parse('customer.created', {})).toMatchObject({
        eventType: 'customer.created',
        entityId: '',
      });
    });

    it('a webhook with no type or no object is refused', async () => {
      const adapter = build();
      await expect(adapter.handleWebhook({ id: 'evt_1', data: { object: {} } })).rejects.toThrow(
        'Invalid Stripe webhook: missing type or data.object',
      );
      await expect(adapter.handleWebhook({ id: 'evt_1', type: 'x' })).rejects.toThrow(
        'Invalid Stripe webhook: missing type or data.object',
      );
    });

    it('a delivery without a signature header is not verified', async () => {
      expect(
        await build().verifyWebhook({ rawBody: Buffer.from('{}'), headers: {}, config: {} } as any),
      ).toBe(false);
    });

    it('lists its methods', async () => {
      expect((await build().listMethods()).map((m) => `${m.id}:${m.type}`)).toEqual([
        'card:card',
        'apple_pay:wallet',
        'google_pay:wallet',
        'sepa_debit:bank_transfer',
        'ideal:bank_transfer',
      ]);
    });
  });

  describe('lava.top', () => {
    const build = (
      opts: {
        provider?: any;
        config?: Record<string, unknown>;
        intent?: any;
        subscription?: any;
      } = {},
    ) => {
      const prisma: any = {
        paymentProvider: {
          findUnique: jest.fn().mockResolvedValue(
            opts.provider !== undefined
              ? opts.provider
              : {
                  code: 'LAVA',
                  isActive: true,
                  currencies: ['RUB', 'USD', 'EUR', 'BRL'],
                  config: { apiKey: 'lava-api-key', defaultOfferId: 'offer-any', ...opts.config },
                },
          ),
        },
        price: { findUnique: jest.fn().mockResolvedValue(null) },
        paymentIntent: {
          findFirst: jest.fn().mockResolvedValue(opts.intent ?? null),
          findMany: jest.fn().mockResolvedValue([]),
          update: jest.fn().mockResolvedValue({}),
        },
        subscription: { findFirst: jest.fn().mockResolvedValue(opts.subscription ?? null) },
      };
      const adapter = new LavaAdapter(prisma);
      const warn = jest.spyOn((adapter as any).logger, 'warn').mockImplementation(() => undefined);
      return { adapter, prisma, warn };
    };
    const input = (o: Record<string, any> = {}) => ({
      orderId: 'ord-1',
      amount: 1490,
      currency: 'RUB',
      mode: 'PAYMENT' as const,
      successUrl: '',
      errorUrl: '',
      metadata: { buyerEmail: 'buyer@example.com' },
      ...o,
    });

    it('a provider that is missing, inactive or points elsewhere is an error before any request', async () => {
      await expect(build({ provider: null }).adapter.getIntentStatus('c1')).rejects.toThrow(
        'LAVA payment provider is not configured or inactive',
      );
      await expect(
        build({ provider: { isActive: false, config: {} } }).adapter.getIntentStatus('c1'),
      ).rejects.toThrow('LAVA payment provider is not configured or inactive');
      await expect(
        build({ config: { apiBaseUrl: 'https://evil.example' } }).adapter.getIntentStatus('c1'),
      ).rejects.toThrow('LAVA adapter: untrusted API host: evil.example');
      await expect(build({ config: { apiKey: '' } }).adapter.getIntentStatus('c1')).rejects.toThrow(
        'LAVA adapter: no API key configured',
      );
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('a currency with no current rate cannot be converted', async () => {
      const { adapter } = build();
      jest.spyOn(adapter.fx, 'quote').mockResolvedValue(null as any);
      const attempt = adapter.createPaymentIntent(input({ currency: 'BRL', amount: 100 }));

      await expect(attempt).rejects.toThrow(BadRequestException);
      await expect(attempt).rejects.toThrow(
        'No current exchange rate for BRL; this price cannot be charged by card right now',
      );
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('an invoice without an id or a payment link is an error', async () => {
      fetchMock.mockReturnValue(answer({ id: 'c1' }, 201));
      await expect(build().adapter.createPaymentIntent(input())).rejects.toThrow(
        'lava.top created no payment link for this offer',
      );
    });

    it("a refusal of lava.top's API is a bad request with its reason; 401 and 5xx are passed on", async () => {
      fetchMock.mockReturnValue(answer({ error: 'amount is below the minimum' }, 422));
      const refused = build().adapter.createPaymentIntent(input());
      await expect(refused).rejects.toThrow(BadRequestException);
      await expect(refused).rejects.toThrow(
        'lava.top could not open this payment: amount is below the minimum',
      );

      fetchMock.mockReturnValue(answer('not json', 401));
      await expect(build().adapter.createPaymentIntent(input())).rejects.toMatchObject({
        message: 'lava.top 401: not json',
        status: 401,
      });
      fetchMock.mockReturnValue(answer({ error: 'down' }, 503));
      await expect(build().adapter.createPaymentIntent(input())).rejects.toMatchObject({
        message: 'lava.top 503: down',
        status: 503,
      });
    });

    it('a renewal without a paid-until date on the first contract is an error', async () => {
      fetchMock.mockReturnValue(answer({ id: 'c1', subscriptionDetails: {} }));
      await expect(
        build().adapter.readRenewal({
          providerSubscriptionId: 'c1',
          currentPeriodEnd: new Date(),
          payload: {},
        }),
      ).rejects.toThrow('lava.top names no paid-until date for c1');
    });

    it('a subscription with no buyer e-mail on record is not cancelled at lava.top', async () => {
      const { adapter, warn } = build({ intent: { snapshot: {} } });
      expect(await adapter.cancelSubscription({ providerSubscriptionId: 'c1' })).toEqual({
        cancelled: false,
      });
      expect(warn).toHaveBeenCalledWith('No buyer email for lava.top subscription c1');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('cancels by first contract and e-mail; gone already counts, another error is passed on', async () => {
      const intent = { snapshot: { lavaInvoice: { buyer: { email: 'buyer@example.com' } } } };
      fetchMock.mockReturnValue(Promise.resolve({ ok: true, status: 204 }));
      expect(
        await build({ intent }).adapter.cancelSubscription({ providerSubscriptionId: 'c1' }),
      ).toEqual({ cancelled: true });
      expect(fetchMock.mock.calls[0][0]).toBe(
        'https://gate.lava.top/api/v1/subscriptions?contractId=c1&email=buyer%40example.com',
      );
      expect(fetchMock.mock.calls[0][1].method).toBe('DELETE');

      fetchMock.mockReturnValue(answer({ error: 'not found' }, 404));
      expect(
        await build({ intent }).adapter.cancelSubscription({ providerSubscriptionId: 'c1' }),
      ).toEqual({ cancelled: true });
      fetchMock.mockReturnValue(answer({ error: 'down' }, 500));
      await expect(
        build({ intent }).adapter.cancelSubscription({ providerSubscriptionId: 'c1' }),
      ).rejects.toMatchObject({ status: 500 });
    });

    it('a webhook with no event type or contract is refused', async () => {
      const { adapter } = build();
      await expect(adapter.handleWebhook({ contractId: 'c1' })).rejects.toThrow(
        BadRequestException,
      );
      await expect(adapter.handleWebhook({ eventType: 'payment.success' })).rejects.toThrow(
        'Invalid lava.top webhook: missing eventType or contractId',
      );
    });

    it('a cancellation whose parent cannot be read is anchored to its own contract', async () => {
      fetchMock.mockReturnValue(answer({ error: 'down' }, 500));
      const { adapter, warn } = build();
      const payload = { eventType: 'subscription.cancelled', contractId: 'c9' };

      expect(await adapter.handleWebhook(payload)).toEqual({
        webhookId: 'lava_c9_subscription.cancelled',
        eventType: 'subscription.cancelled',
        entityId: 'c9',
        rail: 'LAVA',
        payload,
      });
      expect(warn).toHaveBeenCalledWith(
        'Could not resolve parent of lava.top contract c9: lava.top 500: down',
      );
    });
  });

  describe('Hodle', () => {
    const build = (provider: any, intent: any = null) => {
      const prisma: any = {
        paymentIntent: {
          findFirst: jest.fn().mockResolvedValue(intent),
          update: jest.fn().mockResolvedValue({}),
        },
        paymentProvider: { findUnique: jest.fn().mockResolvedValue(provider) },
      };
      const adapter = new HodleAdapter(prisma);
      const warn = jest.spyOn((adapter as any).logger, 'warn').mockImplementation(() => undefined);
      return { adapter, prisma, warn };
    };
    const active = (config: Record<string, unknown> = {}) => ({
      code: 'HODLE',
      isActive: true,
      config: { apiKey: 'hodle-key', ...config },
    });

    it('a provider that is missing, inactive or points elsewhere is an error before any request', async () => {
      await expect(build(null).adapter.depositStatus('d1')).rejects.toThrow(
        'HODLE payment provider is not configured or inactive',
      );
      await expect(
        build(active({ apiBaseUrl: 'https://evil.example' })).adapter.depositStatus('d1'),
      ).rejects.toThrow('HODLE adapter: untrusted API host: evil.example');
      await expect(build(active({ apiKey: '' })).adapter.depositStatus('d1')).rejects.toThrow(
        'HODLE adapter: no API key configured',
      );
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("an error of Hodle's API carries its code, its text and its status", async () => {
      fetchMock.mockReturnValue(answer({ errorCode: 'E42', error: 'nope' }, 422));
      await expect(build(active()).adapter.depositStatus('d1')).rejects.toMatchObject({
        message: 'Hodle 422: E42: nope',
        status: 422,
      });
      fetchMock.mockReturnValue(answer('gateway', 502));
      await expect(build(active()).adapter.depositStatus('d1')).rejects.toMatchObject({
        message: 'Hodle 502: gateway',
        status: 502,
      });
    });

    it('reads the status of a deposit by its external id', async () => {
      fetchMock.mockReturnValue(answer({ data: { status: 'fiat_paid' } }));
      expect(await build(active()).adapter.depositStatus('wallet-1 x')).toBe('FIAT_PAID');
      expect(fetchMock.mock.calls[0][0]).toBe(
        'https://api.hodle.com.br/api/deposit/asset/wallet-1%20x',
      );
      expect(fetchMock.mock.calls[0][1].headers).toEqual({
        Accept: 'application/json',
        Authorization: 'Bearer hodle-key',
      });
    });

    it('a webhook with no event or no deposit id is refused', async () => {
      const { adapter } = build(active());
      await expect(adapter.handleWebhook({ data: { externalId: 'd1' } })).rejects.toThrow(
        BadRequestException,
      );
      await expect(
        adapter.handleWebhook({ event: 'DEPOSIT_PIX_CONFIRMED', data: {} }),
      ).rejects.toThrow('Invalid Hodle webhook: missing event or data.externalId');
    });

    it('a deposit event that settles nothing is recorded and noted', async () => {
      const { adapter, warn } = build(active());
      const payload = {
        event: 'DEPOSIT_ASSET_FAILED',
        data: { externalId: 'd1', errorCode: 'E7' },
      };

      expect(await adapter.handleWebhook(payload)).toEqual({
        webhookId: 'hodle_d1_DEPOSIT_ASSET_FAILED',
        eventType: HODLE_UNMATCHED_EVENT,
        entityId: 'd1',
        rail: 'HODLE',
        payload,
      });
      expect(warn).toHaveBeenCalledWith('Hodle DEPOSIT_ASSET_FAILED for deposit d1: E7');
    });

    it('an accepted dispute for a deposit we do not know is recorded, nothing is written', async () => {
      const { adapter, prisma, warn } = build(active(), null);
      const payload = {
        event: 'DISPUTE_ACCEPTED',
        data: { eventId: 'e1', disputeId: 'med-1', walletCharge: { externalId: 'd404' } },
      };

      expect(await adapter.handleWebhook(payload)).toEqual({
        webhookId: 'hodle_e1',
        eventType: HODLE_UNMATCHED_EVENT,
        entityId: 'd404',
        rail: 'HODLE',
        payload,
      });
      expect(warn).toHaveBeenCalledWith('Hodle MED med-1 accepted for unknown deposit d404');
      expect(prisma.paymentIntent.update).not.toHaveBeenCalled();
    });

    it('a dispute that names no deposit is recorded under its own id', async () => {
      const { adapter, warn } = build(active());
      const payload = { event: 'DISPUTE_CREATED', data: { endToEndId: 'E2E1' } };

      expect(await adapter.handleWebhook(payload)).toMatchObject({
        webhookId: 'hodle_E2E1_DISPUTE_CREATED',
        eventType: HODLE_UNMATCHED_EVENT,
        entityId: 'E2E1',
      });
      expect(warn).toHaveBeenCalledWith('Hodle DISPUTE_CREATED E2E1 names no deposit');
    });
  });
});

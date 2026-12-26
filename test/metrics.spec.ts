// Resolve any hostname to a public IP so the SSRF guard doesn't do real DNS.
jest.mock('dns/promises', () => ({
  lookup: jest.fn().mockResolvedValue([{ address: '93.184.216.34', family: 4 }]),
}));
jest.mock('../src/workers/pinned-post', () => ({
  postToPinnedAddress: jest.fn(),
}));

import * as express from 'express';
import * as request from 'supertest';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { Test } from '@nestjs/testing';
import { ACCESS_POLICY_KEY } from '../src/common/access-policy';
import { requestContext, requestContextMiddleware } from '../src/common/request-context';
import { JwtOrServiceGuard } from '../src/auth/guards/jwt-or-service.guard';
import { ServiceOrOperatorGuard } from '../src/auth/guards/service-or-operator.guard';
import { BacklogService } from '../src/health/backlog.service';
import { httpMetricsMiddleware } from '../src/metrics/http-metrics.middleware';
import { MetricsController } from '../src/metrics/metrics.controller';
import { MetricsService } from '../src/metrics/metrics.service';
import { metrics, registry, statusClass } from '../src/metrics/metrics';
import { Counter, Gauge, Histogram, MAX_SERIES, Registry } from '../src/metrics/registry';
import { OutboxService } from '../src/outbox/outbox.service';
import { emitSecurityEvent, resetSecurityEventSinks } from '../src/security-events/emit';
import { WebhookQueue } from '../src/webhooks/webhook-queue';
import { OutboxProcessor } from '../src/workers/outbox.processor';
import { postToPinnedAddress } from '../src/workers/pinned-post';
import { WebhookProcessor } from '../src/workers/webhook.processor';

/**
 * The service had no metrics at all: how many payments succeeded, how long
 * `POST /v1/credits/consume` takes and whether webhooks are failing could
 * only be read from the tables after the fact. These hold what is counted,
 * and that nothing which names a person, an order or an amount is a label.
 */
describe('metrics', () => {
  beforeEach(() => registry.reset());

  describe('the text format', () => {
    it('writes a counter with its labels, escaped', async () => {
      const r = new Registry();
      const c = r.register(new Counter('things_total', 'Things\nseen', ['kind']));
      c.inc({ kind: 'a"b\\c\nd' });
      c.inc({ kind: 'plain' }, 2);
      c.inc({ kind: 'plain' }, -5);

      expect(await r.expose()).toBe(
        [
          '# HELP things_total Things\\nseen',
          '# TYPE things_total counter',
          'things_total{kind="a\\"b\\\\c\\nd"} 1',
          'things_total{kind="plain"} 2',
          '',
        ].join('\n'),
      );
    });

    it('writes a histogram with cumulative buckets, a sum and a count', async () => {
      const r = new Registry();
      const h = r.register(new Histogram('wait_seconds', 'Wait', ['q'], [0.1, 1]));
      h.observe({ q: 'x' }, 0.05);
      h.observe({ q: 'x' }, 0.5);
      h.observe({ q: 'x' }, 3);
      h.observe({ q: 'x' }, Number.NaN);
      h.observe({ q: 'x' }, -1);

      expect((await r.expose()).split('\n')).toEqual([
        '# HELP wait_seconds Wait',
        '# TYPE wait_seconds histogram',
        'wait_seconds_bucket{q="x",le="0.1"} 1',
        'wait_seconds_bucket{q="x",le="1"} 2',
        'wait_seconds_bucket{q="x",le="+Inf"} 3',
        'wait_seconds_sum{q="x"} 3.55',
        'wait_seconds_count{q="x"} 3',
        '',
      ]);
    });

    it('a gauge is read at the scrape, and one that cannot be read writes no sample', async () => {
      const r = new Registry();
      r.register(
        new Gauge('depth', 'Depth', ['queue'], () => [{ labels: { queue: 'a' }, value: 4 }]),
      );
      r.register(
        new Gauge('broken', 'Broken', [], () => {
          throw new Error('database is away');
        }),
      );

      expect(await r.expose()).toBe(
        [
          '# HELP depth Depth',
          '# TYPE depth gauge',
          'depth{queue="a"} 4',
          '# HELP broken Broken',
          '# TYPE broken gauge',
          '',
        ].join('\n'),
      );
    });

    it('stops taking new label sets at the limit and counts the rest as overflow', () => {
      const c = new Counter('many_total', 'Many', ['id']);
      for (let i = 0; i < MAX_SERIES + 50; i++) c.inc({ id: `v${i}` });

      expect(c.lines().length).toBe(2 + MAX_SERIES + 1);
      expect(c.value({ id: 'overflow' })).toBe(50);
    });

    it('a missing or empty label is `unknown`, a long one is cut', () => {
      const c = new Counter('odd_total', 'Odd', ['rail']);
      c.inc({});
      c.inc({ rail: '' });
      c.inc({ rail: 'x'.repeat(500) });

      expect(c.value({ rail: 'unknown' })).toBe(2);
      expect(c.lines()[3]).toHaveLength('odd_total{rail=""} 1'.length + 123);
    });

    it('refuses the same name twice', () => {
      const r = new Registry();
      r.register(new Counter('once_total', 'Once', []));
      expect(() => r.register(new Counter('once_total', 'Twice', []))).toThrow(/registered twice/);
    });

    it('status classes', () => {
      expect([200, 302, 404, 503, 0, 999].map(statusClass)).toEqual([
        '2xx',
        '3xx',
        '4xx',
        '5xx',
        'other',
        'other',
      ]);
    });
  });

  describe('HTTP requests', () => {
    const app = express();
    app.use(httpMetricsMiddleware);
    app.get('/v1/orders/:id', (_req, res) => res.json({ ok: true }));
    app.post('/v1/credits/consume', (_req, res) => res.status(402).json({}));

    it('are timed under the pattern of the route, never the path', async () => {
      const id = '7b0c1c1e-5a53-4c55-9b6e-2f1f6a1f0b11';
      await request(app).get(`/v1/orders/${id}`).expect(200);
      await request(app).get('/v1/orders/another').expect(200);
      await request(app).post('/v1/credits/consume').expect(402);

      expect(
        metrics.httpRequests.count({ method: 'GET', route: '/v1/orders/:id', status_class: '2xx' }),
      ).toBe(2);
      expect(
        metrics.httpRequests.count({
          method: 'POST',
          route: '/v1/credits/consume',
          status_class: '4xx',
        }),
      ).toBe(1);
      expect(await registry.expose()).not.toContain(id);
    });

    it('a path no route answers is one series, whatever the path', async () => {
      await request(app).get('/wp-admin/a').expect(404);
      await request(app).get('/.env').expect(404);

      expect(
        metrics.httpRequests.count({ method: 'GET', route: 'unmatched', status_class: '4xx' }),
      ).toBe(2);
      const text = await registry.expose();
      expect(text).not.toContain('wp-admin');
      expect(text).not.toContain('.env');
    });
  });

  describe('billing events leaving the outbox', () => {
    const deliver = postToPinnedAddress as jest.Mock;
    const event = (over: Record<string, unknown> = {}) => ({
      id: 'evt-1',
      serviceId: 'svc-club',
      eventType: 'billing.payment.succeeded',
      payload: { order_id: 'o1', user_id: 'user-secret-id', amount: '20.0000' },
      aggregate: {},
      status: 'new',
      attempts: 0,
      createdAt: new Date('2026-07-26T00:00:00.000Z'),
      ...over,
    });
    const club = {
      id: 'svc-club',
      code: 'club',
      isActive: true,
      apiKey: 'club_key',
      webhookUrl: 'https://club.inite.ai/hooks/billing',
    };

    const run = async (events: any[], services: any[]) => {
      const prisma: any = {
        outboxEvent: {
          findMany: jest.fn().mockResolvedValue(events),
          update: jest.fn().mockResolvedValue({}),
        },
        service: { findMany: jest.fn().mockResolvedValue(services) },
      };
      await new OutboxProcessor(new OutboxService(prisma), prisma).process({} as any);
    };

    beforeEach(() => deliver.mockReset());

    it('a delivered event is counted once under its type', async () => {
      deliver.mockResolvedValue({ ok: true, status: 200, statusText: 'OK' });
      await run([event()], [club]);

      expect(
        metrics.billingEvents.value({ event: 'billing.payment.succeeded', outcome: 'delivered' }),
      ).toBe(1);
      const text = await registry.expose();
      expect(text).not.toContain('user-secret-id');
      expect(text).not.toContain('20.0000');
      expect(text).not.toContain('club_key');
    });

    it('an event nobody receives is done with and counted as such', async () => {
      await run(
        [
          event({ id: 'a', serviceId: null, eventType: 'billing.credits.granted' }),
          event({ id: 'b', serviceId: 'svc-gone', eventType: 'billing.credits.granted' }),
        ],
        [],
      );

      expect(
        metrics.billingEvents.value({ event: 'billing.credits.granted', outcome: 'no_recipient' }),
      ).toBe(2);
      expect(deliver).not.toHaveBeenCalled();
    });

    it('a failed attempt is a delivery failure and the event is not counted as done', async () => {
      deliver.mockResolvedValueOnce({ ok: false, status: 500, statusText: 'Server Error' });
      await run([event()], [club]);
      deliver.mockRejectedValueOnce(new Error('socket hang up'));
      await run([event({ eventType: 'billing.payment.refunded' })], [club]);

      expect(
        metrics.eventDeliveryFailures.value({
          event: 'billing.payment.succeeded',
          reason: 'http_status',
        }),
      ).toBe(1);
      expect(
        metrics.eventDeliveryFailures.value({
          event: 'billing.payment.refunded',
          reason: 'no_answer',
        }),
      ).toBe(1);
      expect(
        metrics.billingEvents.value({ event: 'billing.payment.succeeded', outcome: 'delivered' }),
      ).toBe(0);
    });

    it('a webhook address that is not public is a delivery failure', async () => {
      await run([event()], [{ ...club, webhookUrl: 'http://localhost:9000/hook' }]);

      expect(
        metrics.eventDeliveryFailures.value({
          event: 'billing.payment.succeeded',
          reason: 'url_rejected',
        }),
      ).toBe(1);
      expect(deliver).not.toHaveBeenCalled();
    });
  });

  describe('provider webhook jobs', () => {
    const requestId = '0d0e6c4e-51f4-4b34-8d0b-9f4b5f1f3c11';

    it('are counted by rail when the queue finishes or fails one', () => {
      const processor = new WebhookProcessor({} as any, {} as any);
      processor.onCompleted({ data: { rail: 'stripe', webhookId: 'evt_1' } } as any);
      processor.onFailed({ data: { rail: 'stripe', webhookId: 'evt_2' } } as any);
      processor.onFailed(undefined);

      expect(metrics.webhookJobs.value({ rail: 'stripe', outcome: 'completed' })).toBe(1);
      expect(metrics.webhookJobs.value({ rail: 'stripe', outcome: 'failed' })).toBe(1);
      expect(metrics.webhookJobs.value({ rail: 'unknown', outcome: 'failed' })).toBe(1);
    });

    it('a job queued inside a request carries its id, one queued by the sweep carries none', async () => {
      const queue = { add: jest.fn(), getJob: jest.fn().mockResolvedValue(undefined) };
      const webhooks = new WebhookQueue(queue as any);

      await webhooks.enqueue('stripe', 'evt_1');
      await requestContext.run({ requestId }, () => webhooks.enqueue('stripe', 'evt_2'));

      expect(queue.add.mock.calls[0][1]).toEqual({ rail: 'stripe', webhookId: 'evt_1' });
      expect(queue.add.mock.calls[1][1]).toEqual({ rail: 'stripe', webhookId: 'evt_2', requestId });
    });

    it('the worker runs the job under that id, and only if it is one', async () => {
      const seen: Array<string | undefined> = [];
      const prisma: any = {
        webhookEvent: {
          findUnique: jest.fn().mockImplementation(async () => {
            seen.push(requestContext.getRequestId());
            return { status: 'processed' };
          }),
        },
      };
      const processor = new WebhookProcessor(prisma, {} as any);
      const job = (data: Record<string, unknown>) =>
        ({ data: { rail: 'stripe', webhookId: 'evt_1', ...data } }) as any;

      await processor.process(job({ requestId }));
      await processor.process(job({}));
      await processor.process(job({ requestId: 'made up\nline' }));

      expect(seen).toEqual([requestId, undefined, undefined]);
    });
  });

  describe('security events', () => {
    afterEach(() => resetSecurityEventSinks());

    it('are counted by name and outcome as they are written', () => {
      resetSecurityEventSinks({ write: () => undefined });
      emitSecurityEvent({ event: 'webhook.signature_failed', rail: 'stripe' });

      expect(
        metrics.securityEvents.value({ event: 'webhook.signature_failed', outcome: 'refused' }),
      ).toBe(1);
    });
  });

  describe('the scrape', () => {
    const backlog = (report: () => Promise<any>) => ({ report: jest.fn(report) });
    const quiet = { pending: 0, failed: 0, oldestPendingSeconds: null };

    it('is for a monitor with a service key or an operator, like /health/backlog', () => {
      const handler = MetricsController.prototype.scrape;
      expect(Reflect.getMetadata(GUARDS_METADATA, handler)).toEqual([
        JwtOrServiceGuard,
        ServiceOrOperatorGuard,
      ]);
      expect(Reflect.getMetadata(ACCESS_POLICY_KEY, handler)).toEqual([
        { door: 'machine', credential: 'key' },
        { door: 'operator' },
      ]);
    });

    it('writes every metric and reads the backlog once', async () => {
      const source = backlog(async () => ({
        outbox: { pending: 3, failed: 1, oldestPendingSeconds: 42 },
        webhooks: quiet,
      }));
      const service = new MetricsService(source as any);
      const text = await service.expose();
      service.onApplicationShutdown();

      expect(source.report).toHaveBeenCalledTimes(1);
      expect(text).toContain('billing_backlog_items{queue="outbox",state="pending"} 3');
      expect(text).toContain('billing_backlog_items{queue="outbox",state="failed"} 1');
      expect(text).toContain('billing_backlog_oldest_pending_seconds{queue="outbox"} 42');
      expect(text).toContain('billing_backlog_oldest_pending_seconds{queue="webhooks"} 0');
      for (const name of registry.names()) expect(text).toContain(`# TYPE ${name} `);
      expect(text).toMatch(/process_resident_memory_bytes \d+/);
    });

    it('answers in the Prometheus text format, and refuses whoever the guards refuse', async () => {
      const admit = { canActivate: jest.fn().mockReturnValue(true) };
      const moduleRef = await Test.createTestingModule({
        controllers: [MetricsController],
        providers: [
          MetricsService,
          {
            provide: BacklogService,
            useValue: backlog(async () => ({ outbox: quiet, webhooks: quiet })),
          },
        ],
      })
        .overrideGuard(JwtOrServiceGuard)
        .useValue(admit)
        .overrideGuard(ServiceOrOperatorGuard)
        .useValue(admit)
        .compile();
      const app = moduleRef.createNestApplication();
      await app.init();
      try {
        const res = await request(app.getHttpServer()).get('/metrics').expect(200);
        expect(res.headers['content-type']).toBe('text/plain; charset=utf-8; version=0.0.4');
        expect(res.headers['cache-control']).toBe('no-store');
        expect(res.text).toContain('# TYPE billing_events_total counter');
        expect(res.text).toContain('billing_backlog_items{queue="webhooks",state="pending"} 0');

        admit.canActivate.mockReturnValue(false);
        await request(app.getHttpServer()).get('/metrics').expect(403);
      } finally {
        await app.close();
      }
    });

    it('still answers when the database is away: the backlog is left out', async () => {
      const service = new MetricsService(
        backlog(async () => {
          throw new Error('connection refused');
        }) as any,
      );
      const text = await service.expose();
      service.onApplicationShutdown();

      expect(text).toContain('# TYPE billing_backlog_items gauge');
      expect(text).not.toContain('billing_backlog_items{');
      expect(text).toContain('# TYPE http_request_duration_seconds histogram');
    });
  });

  it('the request context middleware and the timer work together', async () => {
    const app = express();
    app.use(requestContextMiddleware);
    app.use(httpMetricsMiddleware);
    app.get('/health', (_req, res) => res.json({ status: 'ok' }));

    const res = await request(app).get('/health').expect(200);

    expect(res.headers['x-request-id']).toBeDefined();
    expect(
      metrics.httpRequests.count({ method: 'GET', route: '/health', status_class: '2xx' }),
    ).toBe(1);
  });
});

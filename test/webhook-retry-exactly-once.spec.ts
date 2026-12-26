/**
 * A provider webhook whose processing fails is run again by the queue, and
 * however many times it runs, the payment is fulfilled once.
 *
 * Before: the job queued at intake had one attempt, the recovery sweep does
 * not look at `failed` rows, and the failed job kept its id in Redis, so even
 * the provider's own re-delivery was answered 200 and queued nothing. A paid
 * order whose first attempt met a provider status endpoint that was down for
 * a second stayed unpaid until a person noticed.
 *
 * Real Postgres, real Redis, the real queue, worker, processor, orchestrator
 * and credit ledger. Only the rail is a stub: it is where the failure comes
 * from.
 */
import { randomUUID } from 'node:crypto';
import { BullModule, getQueueToken } from '@nestjs/bullmq';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import { Queue, Worker } from 'bullmq';
import { bullConnectionFromUrl } from '../src/common/redis-connection';
import { CreditsService } from '../src/credits/credits.service';
import { OutboxService } from '../src/outbox/outbox.service';
import { PaymentOrchestratorService } from '../src/payment-orchestrator/payment-orchestrator.service';
import {
  WEBHOOKS_QUEUE,
  WEBHOOK_JOB_OPTIONS,
  WebhookJobData,
  WebhookQueue,
  webhookJobId,
} from '../src/webhooks/webhook-queue';
import { WebhookQueueModule } from '../src/webhooks/webhook-queue.module';
import { WebhooksService } from '../src/webhooks/webhooks.service';
import { WebhookProcessor } from '../src/workers/webhook.processor';
import { WebhookRecoveryScheduler } from '../src/workers/webhook-recovery.scheduler';
import { workerBullPrefix } from './helpers/isolation';
import { makeIntent, makeOrder, makePlan } from './helpers/billing-db';

const RAIL = 'RETRYRAIL';
const CREDITS = 10; // makePlan: creditsPerPeriod

jest.setTimeout(60_000);

describe('a provider webhook that fails is retried and fulfils once', () => {
  const prisma = new PrismaClient() as any;
  const connection = bullConnectionFromUrl(process.env.REDIS_URL);
  const run = randomUUID().slice(0, 8);
  const user = `user-${run}`;

  const outbox = new OutboxService(prisma);
  const credits = new CreditsService(prisma, undefined, outbox);
  const orchestrator = new PaymentOrchestratorService(
    prisma,
    outbox,
    { processMultiLevelCommissions: jest.fn() } as any,
    { track: jest.fn() } as any,
    credits,
  );

  /** What the provider's status endpoint does on each call, in order; then it says paid. */
  let providerCalls: Array<'down' | 'paid'> = [];
  let statusCalls = 0;
  orchestrator.registerAdapter({
    rail: () => RAIL,
    getIntentStatus: async () => {
      statusCalls++;
      if (providerCalls.shift() === 'down') throw new Error('provider status endpoint is down');
      return { status: 'paid', amount: 29, currency: 'USD', providerData: {} };
    },
  } as any);

  /** Fails the write that marks the event processed, as many times as asked. */
  let failMarkingProcessed = 0;
  const flaky = new Proxy(prisma, {
    get(target, prop) {
      if (prop !== 'webhookEvent') return target[prop];
      return new Proxy(target.webhookEvent, {
        get(model, method) {
          if (method !== 'update') return model[method].bind(model);
          return (args: any) => {
            if (args?.data?.status === 'processed' && failMarkingProcessed > 0) {
              failMarkingProcessed--;
              return Promise.reject(new Error('connection lost after the payment committed'));
            }
            return model.update(args);
          };
        },
      });
    },
  });

  // The policy itself (five attempts) with the waits shortened: 2+4+8+16 s of
  // backoff per case would say nothing more than 4 x 50 ms does.
  const queue = new Queue<WebhookJobData>(WEBHOOKS_QUEUE, {
    connection,
    prefix: `${workerBullPrefix()}-retry-${run}`,
    defaultJobOptions: { ...WEBHOOK_JOB_OPTIONS, backoff: { type: 'fixed', delay: 50 } },
  });
  const webhookQueue = new WebhookQueue(queue);
  const intake = new WebhooksService(prisma, webhookQueue);
  const processor = new WebhookProcessor(flaky, orchestrator);
  let worker: Worker;

  beforeAll(async () => {
    worker = new Worker<WebhookJobData>(WEBHOOKS_QUEUE, (job) => processor.process(job), {
      connection,
      prefix: `${workerBullPrefix()}-retry-${run}`,
      concurrency: 5,
    });
    // A job that fails for good is an expected outcome here, not an error.
    worker.on('error', () => undefined);
    await worker.waitUntilReady();
  });

  beforeEach(() => {
    providerCalls = [];
    statusCalls = 0;
    failMarkingProcessed = 0;
  });

  afterAll(async () => {
    await worker.close();
    await queue.obliterate({ force: true });
    await queue.close();
    await prisma.webhookEvent.deleteMany({ where: { rail: RAIL } });
    await prisma.operatorItem.deleteMany({ where: { key: { contains: run } } });
    await prisma.outboxEvent.deleteMany({
      where: { payload: { path: ['user_id'], equals: user } },
    });
    await prisma.creditBalance.deleteMany({ where: { userId: user } });
    await prisma.entitlement.deleteMany({ where: { userId: user } });
    await prisma.subscription.deleteMany({ where: { userId: user } });
    await prisma.order.deleteMany({ where: { userId: user } });
    await prisma.product.deleteMany({ where: { code: { contains: run } } });
    await prisma.service.deleteMany({ where: { code: `svc-${run}` } });
    await prisma.$disconnect();
  });

  /** A one-off purchase with credits, waiting for its provider's webhook. */
  async function purchase(idPrefix = 'wh-') {
    const price = await makePlan(prisma, run);
    const order = await makeOrder(prisma, price, user, { mode: 'PAYMENT' });
    const intent = await makeIntent(prisma, order, { rail: RAIL });
    const webhookId = `${idPrefix}${run}-${randomUUID().slice(0, 8)}`;
    const deliver = () =>
      intake.storeWebhookEvent(RAIL, webhookId, 'payment.paid', intent.providerIntentId, {});
    const event = (): Promise<any> =>
      prisma.webhookEvent.findUnique({ where: { rail_webhookId: { rail: RAIL, webhookId } } });
    return { price, order, intent, webhookId, deliver, event };
  }

  async function until<T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
    const deadline = Date.now() + 20_000;
    for (;;) {
      const value = await read();
      if (done(value)) return value;
      if (Date.now() > deadline) throw new Error(`gave up waiting: ${JSON.stringify(value)}`);
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  /** Everything a paid order hands out, counted. */
  async function fulfilment(p: { order: any; price: any; intent: any }) {
    const serviceId = p.price.product.serviceId;
    const balance = await prisma.creditBalance.findFirst({ where: { userId: user, serviceId } });
    const grants = await prisma.creditUsage.findMany({ where: { orderId: p.order.id } });
    return {
      order: (await prisma.order.findUnique({ where: { id: p.order.id } })).status,
      intent: (await prisma.paymentIntent.findUnique({ where: { id: p.intent.id } })).status,
      invoices: await prisma.invoice.count({ where: { orderId: p.order.id } }),
      grants: grants.map((g: any) => [g.type, g.amount]),
      granted: balance?.totalGranted ?? 0,
      paidEvents: await prisma.outboxEvent.count({
        where: {
          eventType: 'billing.payment.status_changed',
          payload: { path: ['payment_intent_id'], equals: p.intent.id },
        },
      }),
    };
  }

  const once = {
    order: 'paid',
    intent: 'paid',
    invoices: 1,
    grants: [['grant', CREDITS]],
    paidEvents: 1,
  };

  it('queues what intake and the recovery sweep queue under one policy', async () => {
    // The module as the application registers it, against the real Redis.
    const app = await Test.createTestingModule({
      imports: [
        BullModule.forRoot({ connection, prefix: `${workerBullPrefix()}-policy-${run}` }),
        WebhookQueueModule,
      ],
    }).compile();
    const registered = app.get<Queue>(getQueueToken(WEBHOOKS_QUEUE), { strict: false });
    try {
      const port = app.get(WebhookQueue);
      const lock: any = { runWithLock: (_k: string, _t: number, fn: () => unknown) => fn() };
      const rows = [{ rail: RAIL, webhookId: 'from-sweep', status: 'received' }];
      const sweep = new WebhookRecoveryScheduler(
        { webhookEvent: { findMany: async () => rows } } as any,
        lock,
        port,
      );
      await new WebhooksService(
        { webhookEvent: { create: async () => ({}) } } as any,
        port,
      ).storeWebhookEvent(RAIL, 'from-intake', 'payment.paid', 'pi', {});
      await sweep.sweep();

      const fromIntake = await registered.getJob(webhookJobId(RAIL, 'from-intake'));
      const fromSweep = await registered.getJob(webhookJobId(RAIL, 'from-sweep'));
      expect(fromIntake!.opts).toMatchObject(WEBHOOK_JOB_OPTIONS);
      expect(fromSweep!.opts).toMatchObject(WEBHOOK_JOB_OPTIONS);
      expect(fromIntake!.opts.attempts).toBe(5);
    } finally {
      await registered.obliterate({ force: true });
      await app.close();
    }
  });

  it('pays once when the provider is down for the first two attempts', async () => {
    const p = await purchase();
    providerCalls = ['down', 'down'];

    await p.deliver();
    const event = await until(p.event, (e) => e.status === 'processed');

    expect(statusCalls).toBe(3);
    expect(event.attempts).toBe(2);
    expect(await fulfilment(p)).toMatchObject({ ...once, granted: CREDITS });
    // The queue had attempts left each time: nobody was asked to look.
    expect(await prisma.operatorItem.count({ where: { key: { contains: p.webhookId } } })).toBe(0);
  });

  it('pays once when an attempt fails after the payment committed', async () => {
    const p = await purchase();
    const before = (await fulfilment(p)).granted;
    // Fulfilment commits, then the write that records it fails: the event is
    // `failed` with the order already paid, and the queue runs it again.
    failMarkingProcessed = 2;

    await p.deliver();
    const event = await until(p.event, (e) => e.status === 'processed');

    expect(statusCalls).toBe(3);
    expect(event.attempts).toBe(2);
    const after = await fulfilment(p);
    expect(after).toMatchObject(once);
    expect(after.granted - before).toBe(CREDITS);
  });

  it('pays once when the same webhook is delivered five times at once and fails once', async () => {
    const p = await purchase();
    const before = (await fulfilment(p)).granted;
    providerCalls = ['down'];

    await Promise.all(Array.from({ length: 5 }, () => p.deliver()));
    await until(p.event, (e) => e.status === 'processed');

    const after = await fulfilment(p);
    expect(after).toMatchObject(once);
    expect(after.granted - before).toBe(CREDITS);
  });

  it('queues and pays once an event whose provider id has colons in it', async () => {
    // BullMQ refuses a custom job id with a colon in it; the id used to be
    // `webhook:<rail>:<id>` as it stood, so this `add` threw at intake.
    const p = await purchase('evt:urn:');
    const before = (await fulfilment(p)).granted;
    providerCalls = ['down'];

    await Promise.all(Array.from({ length: 5 }, () => p.deliver()));
    await until(p.event, (e) => e.status === 'processed');

    expect(statusCalls).toBe(2);
    const after = await fulfilment(p);
    expect(after).toMatchObject(once);
    expect(after.granted - before).toBe(CREDITS);
  });

  it('tells a person once when the queue gives up, then pays once on the re-delivery', async () => {
    const p = await purchase();
    const before = (await fulfilment(p)).granted;
    providerCalls = Array(5).fill('down');

    await p.deliver();
    const job = await until(
      () => queue.getJob(webhookJobId(RAIL, p.webhookId)),
      (j) => !!j && !!j.finishedOn,
    );
    expect(job!.attemptsMade).toBe(5);
    expect(await p.event()).toMatchObject({ status: 'failed', attempts: 5 });
    expect((await fulfilment(p)).order).toBe('created');
    const told = await prisma.operatorItem.findMany({
      where: { kind: 'webhook_failed', key: { contains: p.webhookId } },
    });
    expect(told).toHaveLength(1);

    // The failed job is still in Redis under the event's id. The provider
    // sends the webhook again: this used to be answered 200 and queue nothing.
    await p.deliver();
    await until(p.event, (e) => e.status === 'processed');

    expect(statusCalls).toBe(6);
    const after = await fulfilment(p);
    expect(after).toMatchObject(once);
    expect(after.granted - before).toBe(CREDITS);
  });

  it('is queued again by the sweep after the queue gave up, and pays once', async () => {
    const lock: any = { runWithLock: (_k: string, _t: number, fn: () => unknown) => fn() };
    const sweep = new WebhookRecoveryScheduler(prisma, lock, webhookQueue);
    const p = await purchase();
    const old = await purchase();
    const before = (await fulfilment(p)).granted;
    providerCalls = Array(10).fill('down');

    await Promise.all([p.deliver(), old.deliver()]);
    for (const each of [p, old]) {
      await until(
        () => queue.getJob(webhookJobId(RAIL, each.webhookId)),
        (j) => !!j && !!j.finishedOn,
      );
    }

    // The provider is back. A sweep right away leaves both: the last attempt
    // was a moment ago.
    await sweep.sweep();
    expect(statusCalls).toBe(10);

    const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000);
    const where = (each: typeof p) => ({
      rail_webhookId: { rail: RAIL, webhookId: each.webhookId },
    });
    // One failed 31 minutes ago; the other arrived seven hours ago.
    await prisma.webhookEvent.update({ where: where(p), data: { processedAt: ago(31) } });
    await prisma.webhookEvent.update({
      where: where(old),
      data: { processedAt: ago(31), receivedAt: ago(7 * 60) },
    });

    await sweep.sweep();
    await until(p.event, (e) => e.status === 'processed');

    const after = await fulfilment(p);
    expect(after).toMatchObject(once);
    expect(after.granted - before).toBe(CREDITS);
    expect(statusCalls).toBe(11);
    expect(await old.event()).toMatchObject({ status: 'failed', attempts: 5 });
    expect((await fulfilment(old)).order).toBe('created');
  });
});

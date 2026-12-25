import { Test, TestingModule } from '@nestjs/testing';
import { getQueueToken } from '@nestjs/bullmq';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import * as request from 'supertest';
import { TestAppModule } from './test-app.module';
import { PrismaService } from '../src/common/services/prisma.service';
import { JwtAuthGuard } from '../src/auth/guards/jwt-auth.guard';
import { JwtOrServiceGuard } from '../src/auth/guards/jwt-or-service.guard';
import { MockJwtAuthGuard, MockJwtOrServiceGuard } from './mocks/auth.mock';
import {
  CheckoutLinkOrJwtGuard,
  CheckoutLinkOrJwtOrServiceGuard,
} from '../src/checkout/checkout-link.guard';
import { cleanupTestData } from './helpers/cleanup.helper';
import { WebhookProcessor } from '../src/workers/webhook.processor';
import { WebhookRecoveryScheduler } from '../src/workers/webhook-recovery.scheduler';
import { CryptoWatcherScheduler } from '../src/workers/crypto-watcher.scheduler';
import { WebhooksService } from '../src/webhooks/webhooks.service';
import { WEBHOOKS_QUEUE } from '../src/webhooks/webhook-queue';
import { CryptoAdapter } from '../src/adapters/crypto/crypto.adapter';
import { CHAINS } from '../src/adapters/crypto/chains';
import { PaymentOrchestratorService } from '../src/payment-orchestrator/payment-orchestrator.service';

/**
 * A crypto payment whose recording is cut short, against a real database.
 *
 * Recording a transfer is several writes: the transfer with its invoice, the
 * transfer on the payment, the event the processor settles from, the job. A
 * process stopped between two of them (stood in for here by an error thrown at
 * that boundary) must leave something the next poll finishes, and finishing
 * must pay the order and grant what it sells exactly once — also when two
 * polls finish it at the same moment.
 *
 * Only the chain APIs are faked.
 */
describe('Crypto watcher: a payment cut short is finished once', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  let adapter: CryptoAdapter;
  let watcher: CryptoWatcherScheduler;
  let webhooks: WebhooksService;
  let processor: WebhookProcessor;
  const realFetch = global.fetch;

  const TON_WALLET = 'EQDwB8YlfqX_bYO4cGGSkIJYUcgqlij6fhuEwEAhLAppLbEV';
  const TON_WALLET_RAW = '0:F007C6257EA5FF6D83B870619290825851C82A9628FA7E1B84C040212C0A692D';
  const TON_USDT_RAW = '0:B113A994B5024A16719F69139328EB759596C38A25F59028B146FECDC3621DFE';
  const EVM_WALLET = '0x1111111111111111111111111111111111111111';
  const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
  const CREDITS = 50;

  /** What each fake chain API currently reports. */
  const chain = {
    ton: [] as any[],
    evm: { latest: 1_000_000n, logs: [] as any[] },
  };

  const asUser = () => {
    MockJwtAuthGuard.testUserRoles = ['user'];
  };
  const asAdmin = () => {
    MockJwtAuthGuard.testUserRoles = ['admin'];
  };
  const http = () => request(app.getHttpServer());

  interface Opened {
    orderId: string;
    intentId: string;
    invoiceId: string;
    amountRaw: string;
    txHash: string;
  }

  let seq = 0;
  const open = async (cryptoChain: 'TON' | 'ETH'): Promise<Opened> => {
    asUser();
    const session = await http()
      .post('/v1/checkout/sessions')
      .send({ priceCode: 'crypto-resume-usd', mode: 'PAYMENT' })
      .expect(201);
    const orderId = session.body.sessionId as string;
    const paid = await http()
      .post(`/v1/checkout/sessions/${orderId}/pay`)
      .send({
        rail: 'CRYPTO',
        cryptoChain,
        cryptoToken: cryptoChain === 'TON' ? 'USDT' : 'USDC',
      });
    if (paid.status !== 200) throw new Error(`pay: ${paid.status} ${JSON.stringify(paid.body)}`);
    const intent = await prisma.paymentIntent.findUnique({
      where: { id: paid.body.paymentIntentId },
    });
    seq += 1;
    return {
      orderId,
      intentId: paid.body.paymentIntentId,
      invoiceId: intent!.providerIntentId!,
      amountRaw: paid.body.payment.amountRaw,
      txHash:
        cryptoChain === 'TON'
          ? Buffer.from(`ton-resume-${seq}-${orderId}`).toString('hex')
          : `0x${seq.toString(16).padStart(8, '0')}${orderId.replace(/-/g, '')}`.padEnd(66, '0'),
    };
  };

  /** The customer's transfer arrives on TON, where a transfer is final when first seen. */
  const sendOnTon = (o: Opened) => {
    chain.ton = [
      {
        source: '0:4C532D64E6BFB75203BD796AB4731572DC17C9E14694EFEEACBBD5E402B77567',
        destination: TON_WALLET_RAW,
        amount: o.amountRaw,
        jetton_master: TON_USDT_RAW,
        // Toncenter reports the hash in base64; it is kept in hex.
        transaction_hash: Buffer.from(o.txHash, 'hex').toString('base64'),
        transaction_now: Math.floor(Date.now() / 1000),
        transaction_aborted: false,
      },
    ];
  };

  /** The customer's transfer is mined on Ethereum in `block`; it deepens as `chain.evm.latest` grows. */
  const sendOnEth = (o: Opened, block: bigint) => {
    chain.evm.logs = [
      {
        blockNumber: `0x${block.toString(16)}`,
        transactionHash: o.txHash,
        data: `0x${BigInt(o.amountRaw).toString(16)}`,
        topics: [
          TRANSFER_TOPIC,
          `0x${'22'.repeat(20).padStart(64, '0')}`,
          `0x${EVM_WALLET.slice(2).padStart(64, '0')}`,
        ],
        removed: false,
      },
    ];
  };

  /**
   * Run every stored crypto event through the processor, then wait until none
   * is in flight. The queue's own worker runs here too and may hold an event
   * when this asks for it; whichever of the two takes it, it is taken once.
   */
  const runProcessor = async () => {
    const events = await prisma.webhookEvent.findMany({ where: { rail: 'CRYPTO' } });
    for (const event of events) {
      await processor.process({ data: { rail: 'CRYPTO', webhookId: event.webhookId } } as any);
    }
    for (let i = 0; i < 100; i++) {
      const inFlight = await prisma.webhookEvent.count({
        where: { rail: 'CRYPTO', status: 'processing' },
      });
      if (inFlight === 0) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('a crypto event is still being processed');
  };

  const finalEvents = (o: Opened) =>
    prisma.webhookEvent.count({
      where: { rail: 'CRYPTO', entityId: o.invoiceId, eventType: 'payment.paid' },
    });

  const state = async (o: Opened) => {
    const [order, intent, invoice, transfers, grants, invoices, events, succeeded] =
      await Promise.all([
        prisma.order.findUnique({ where: { id: o.orderId } }),
        prisma.paymentIntent.findUnique({ where: { id: o.intentId } }),
        prisma.cryptoInvoice.findUnique({ where: { invoiceId: o.invoiceId } }),
        prisma.cryptoTransfer.findMany({ where: { txHash: o.txHash } }),
        prisma.creditUsage.findMany({ where: { orderId: o.orderId } }),
        prisma.invoice.count({ where: { orderId: o.orderId } }),
        finalEvents(o),
        prisma.outboxEvent.count({
          where: {
            eventType: 'billing.payment.succeeded',
            payload: { path: ['order_id'], equals: o.orderId },
          },
        }),
      ]);
    return {
      order: order?.status,
      intent: intent?.status,
      invoice: invoice?.status,
      invoiceTx: invoice?.txHash ?? null,
      transfers: transfers.map((t) => `${t.status}:${t.isFinal ? 'final' : 'seen'}`),
      creditsGranted: grants.reduce((sum, g) => sum + g.amount, 0),
      grants: grants.length,
      invoices,
      finalEvents: events,
      succeeded,
    };
  };

  /**
   * The read-only query an operator runs to list crypto invoices a transaction
   * has paid whose payment is not settled, and why. Kept here so that what it
   * finds is checked against the states these tests produce.
   */
  const STRANDED_SQL = `
    SELECT i.invoice_id, i.chain, i.token, i.amount_raw, i.status AS invoice_status,
           i.tx_hash, i.paid_at,
           t.id AS transfer_id, t.status AS transfer_status, t.is_final,
           (t.resolved_by IS NOT NULL) AS assigned_by_admin,
           p.id AS payment_intent_id, p.status::text AS intent_status,
           o.id AS order_id, o.status::text AS order_status,
           w.status::text AS final_event_status, w.last_error,
           CASE
             WHEN t.id IS NULL THEN 'no_transfer_row'
             WHEN w.id IS NULL THEN 'no_final_event'
             WHEN w.status::text <> 'processed' THEN 'final_event_not_processed'
             ELSE 'processed_but_unsettled'
           END AS state
      FROM billing.crypto_invoices i
      LEFT JOIN billing.crypto_transfers t
             ON t.chain = i.chain AND t.tx_hash = i.tx_hash AND t.token = i.token
      LEFT JOIN billing.payment_intents p
             ON p.provider_intent_id = i.invoice_id AND p.rail = 'CRYPTO'
      LEFT JOIN billing.orders o ON o.id = p.order_id
      LEFT JOIN billing.webhook_events w
             ON w.rail = 'CRYPTO'
            AND w.webhook_id = 'crypto_' || i.chain || '_' || i.tx_hash || '_final'
     WHERE i.tx_hash IS NOT NULL
       AND (i.status = 'paid' OR t.is_final)
       AND (p.id IS NULL OR p.status::text NOT IN ('paid', 'refunded'))
     ORDER BY i.updated_at`;

  const strandedState = async (o: Opened): Promise<string | null> => {
    const rows =
      await prisma.$queryRawUnsafe<Array<{ invoice_id: string; state: string }>>(STRANDED_SQL);
    return rows.find((row) => row.invoice_id === o.invoiceId)?.state ?? null;
  };

  const PAID_ONCE = {
    order: 'paid',
    intent: 'paid',
    invoice: 'paid',
    transfers: ['matched:final'],
    creditsGranted: CREDITS,
    grants: 1,
    invoices: 1,
    finalEvents: 1,
    succeeded: 1,
  };

  /** After the order is paid: more polls and more deliveries of the event change nothing. */
  const expectPaidOnceAndStable = async (o: Opened) => {
    expect(await state(o)).toMatchObject(PAID_ONCE);
    expect(await strandedState(o)).toBeNull();
    expect((await watcher.poll()).resumed).toBe(0);
    await runProcessor();
    expect(await watcher.resume()).toBe(0);
    await runProcessor();
    expect(await state(o)).toMatchObject(PAID_ONCE);
  };

  beforeAll(async () => {
    (global as any).fetch = jest.fn(async (url: string, init?: any) => {
      const host = new URL(url).host;
      let body: any = {};
      if (host.includes('toncenter')) {
        body = { jetton_transfers: chain.ton };
      } else if (host.includes('er-api')) {
        body = {
          result: 'success',
          time_last_update_unix: Math.floor(Date.now() / 1000),
          rates: { USD: 1 },
        };
      } else if (init?.body) {
        // An EVM JSON-RPC node.
        const call = JSON.parse(init.body);
        if (call.method === 'eth_blockNumber') {
          body = { result: `0x${chain.evm.latest.toString(16)}` };
        } else if (call.method === 'eth_getLogs') {
          const from = BigInt(call.params[0].fromBlock);
          const to = BigInt(call.params[0].toBlock);
          body = {
            result: chain.evm.logs.filter(
              (log) => BigInt(log.blockNumber) >= from && BigInt(log.blockNumber) <= to,
            ),
          };
        }
      }
      return { ok: true, status: 200, json: async () => body };
    });

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [TestAppModule],
    })
      .overrideGuard(JwtAuthGuard)
      .useClass(MockJwtAuthGuard)
      .overrideGuard(JwtOrServiceGuard)
      .useClass(MockJwtOrServiceGuard)
      .overrideGuard(CheckoutLinkOrJwtGuard)
      .useClass(MockJwtAuthGuard)
      .overrideGuard(CheckoutLinkOrJwtOrServiceGuard)
      .useClass(MockJwtOrServiceGuard)
      .compile();

    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    await app.init();
    prisma = app.get(PrismaService);
    adapter = app.get(CryptoAdapter);
    watcher = app.get(CryptoWatcherScheduler);
    webhooks = app.get(WebhooksService);
    processor = app.get(WebhookProcessor);

    await prisma.paymentProvider.deleteMany({});
    const product = await prisma.product.create({
      data: {
        code: 'crypto-resume',
        name: 'Crypto resume',
        moduleScope: 'test',
        type: 'one_time',
        isActive: true,
        metadata: { credits: CREDITS },
      },
    });
    await prisma.price.create({
      data: {
        productId: product.id,
        code: 'crypto-resume-usd',
        currency: 'USD',
        amount: 100,
        isActive: true,
      },
    });

    asAdmin();
    await http()
      .put('/v1/admin/crypto/settings')
      .send({ isActive: true, wallets: { TON: TON_WALLET, EVM: EVM_WALLET } })
      .expect(200);
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    chain.ton = [];
    chain.evm.logs = [];
    // Each test leaves nothing for the next one's poll to watch or resume.
    await prisma.cryptoInvoice.updateMany({
      where: { status: { in: ['awaiting', 'confirming'] } },
      data: { status: 'cancelled' },
    });
    await prisma.cryptoScanCursor.deleteMany({});
  });

  afterAll(async () => {
    (global as any).fetch = realFetch;
    MockJwtAuthGuard.testUserRoles = ['user'];
    await prisma.$executeRawUnsafe(
      'DROP TRIGGER IF EXISTS test_stop_transfer ON billing.crypto_transfers',
    );
    await prisma.$executeRawUnsafe('DROP FUNCTION IF EXISTS billing.test_stop_transfer()');
    await cleanupTestData(prisma);
    await prisma.cryptoScanCursor.deleteMany({});
    await app.close();
    await prisma.$disconnect();
    await new Promise((r) => setTimeout(r, 200));
  });

  describe('a transfer that is final when first seen (TON)', () => {
    it('stopped inside the ledger, after the invoice is claimed: nothing is kept, and the next poll records it whole', async () => {
      const o = await open('TON');
      sendOnTon(o);

      // The database refuses the transfer's row, after the invoice has been
      // claimed in the same transaction.
      await prisma.$executeRawUnsafe(`
        CREATE OR REPLACE FUNCTION billing.test_stop_transfer() RETURNS trigger AS $$
        BEGIN RAISE EXCEPTION 'stopped before the transfer row'; END $$ LANGUAGE plpgsql`);
      await prisma.$executeRawUnsafe(`
        CREATE TRIGGER test_stop_transfer BEFORE INSERT ON billing.crypto_transfers
        FOR EACH ROW EXECUTE FUNCTION billing.test_stop_transfer()`);
      try {
        const report = await watcher.poll();
        expect(report.chains.find((c) => c.chain === 'TON')?.lastError).toContain(
          'stopped before the transfer row',
        );
      } finally {
        await prisma.$executeRawUnsafe(
          'DROP TRIGGER test_stop_transfer ON billing.crypto_transfers',
        );
      }

      // The claim went with the row it belongs to: the invoice is still open.
      expect(await state(o)).toMatchObject({
        order: 'created',
        invoice: 'awaiting',
        invoiceTx: null,
        transfers: [],
        finalEvents: 0,
      });
      expect(await strandedState(o)).toBeNull();

      await watcher.poll();
      await runProcessor();
      await expectPaidOnceAndStable(o);
    });

    it('stopped after the ledger, before the transfer is on the payment', async () => {
      const o = await open('TON');
      sendOnTon(o);
      jest.spyOn(adapter, 'attach').mockRejectedValueOnce(new Error('stopped before attach'));

      await watcher.poll();
      await runProcessor();

      const stranded = await state(o);
      expect(stranded).toMatchObject({
        order: 'created',
        invoice: 'paid',
        transfers: ['matched:final'],
        grants: 0,
        finalEvents: 0,
      });
      const intent = await prisma.paymentIntent.findUnique({ where: { id: o.intentId } });
      expect((intent!.snapshot as any).observedTransfer).toBeUndefined();
      expect(await strandedState(o)).toBe('no_final_event');

      const report = await watcher.poll();
      expect(report.resumed).toBe(1);
      await runProcessor();
      await expectPaidOnceAndStable(o);
    });

    it('stopped after the transfer is on the payment, before the event is stored', async () => {
      const o = await open('TON');
      sendOnTon(o);
      jest
        .spyOn(webhooks, 'storeWebhookEvent')
        .mockRejectedValueOnce(new Error('stopped before the event'));

      await watcher.poll();
      await runProcessor();
      expect(await state(o)).toMatchObject({
        order: 'created',
        intent: 'created',
        invoice: 'paid',
        transfers: ['matched:final'],
        grants: 0,
        finalEvents: 0,
      });

      expect(await strandedState(o)).toBe('no_final_event');

      // The chain no longer needs to report it: what is in the database is enough.
      chain.ton = [];
      const report = await watcher.poll();
      expect(report.resumed).toBe(1);
      await runProcessor();
      await expectPaidOnceAndStable(o);
    });

    it('stopped after the event is stored, before it is queued: the recovery sweep queues it', async () => {
      const o = await open('TON');
      sendOnTon(o);
      const queue = app.get(getQueueToken(WEBHOOKS_QUEUE), { strict: false });
      jest.spyOn(queue, 'add').mockRejectedValueOnce(new Error('stopped before the queue'));

      await watcher.poll();
      expect(await state(o)).toMatchObject({ order: 'created', finalEvents: 1, grants: 0 });
      expect(await strandedState(o)).toBe('final_event_not_processed');
      // The event exists, so this is not the watcher's to resume.
      expect(await watcher.resume()).toBe(0);

      await prisma.webhookEvent.updateMany({
        where: { rail: 'CRYPTO', entityId: o.invoiceId },
        data: { receivedAt: new Date(Date.now() - 10 * 60_000) },
      });
      const added = jest.spyOn(queue, 'add');
      await app.get(WebhookRecoveryScheduler).sweep();
      expect(added.mock.calls.map((c: any[]) => c[1])).toContainEqual({
        rail: 'CRYPTO',
        webhookId: `crypto_TON_${o.txHash}_final`,
      });

      await runProcessor();
      await expectPaidOnceAndStable(o);
    });

    it('two resumes at once, and two deliveries of the event at once, pay the order once', async () => {
      const o = await open('TON');
      sendOnTon(o);
      jest
        .spyOn(webhooks, 'storeWebhookEvent')
        .mockRejectedValueOnce(new Error('stopped before the event'));
      await watcher.poll();
      chain.ton = [];
      expect(await state(o)).toMatchObject({ order: 'created', finalEvents: 0 });

      const resumed = await Promise.all([
        watcher.resume(),
        watcher.resume(),
        watcher.resume(),
        watcher.resume(),
      ]);
      expect(resumed.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(1);
      expect(await finalEvents(o)).toBe(1);

      const job = { data: { rail: 'CRYPTO', webhookId: `crypto_TON_${o.txHash}_final` } } as any;
      await Promise.all([
        processor.process(job),
        processor.process(job),
        processor.process(job),
        watcher.resume(),
      ]);
      await runProcessor();
      await expectPaidOnceAndStable(o);
    });

    it('a resume racing the poll that is recording the same transfer pays the order once', async () => {
      const o = await open('TON');
      sendOnTon(o);

      await Promise.all([watcher.poll(), watcher.resume(), watcher.poll(), watcher.resume()]);
      await watcher.poll();
      await runProcessor();
      await expectPaidOnceAndStable(o);
    });

    it('leaves alone a payment whose money is already applied, even with no event to show for it', async () => {
      const o = await open('TON');
      sendOnTon(o);
      await watcher.poll();
      await runProcessor();
      expect(await state(o)).toMatchObject(PAID_ONCE);

      await prisma.webhookEvent.deleteMany({ where: { rail: 'CRYPTO', entityId: o.invoiceId } });
      const before = await prisma.paymentIntent.findUnique({ where: { id: o.intentId } });

      expect(await watcher.resume()).toBe(0);
      expect(await finalEvents(o)).toBe(0);
      const after = await prisma.paymentIntent.findUnique({ where: { id: o.intentId } });
      expect(after!.snapshot).toEqual(before!.snapshot);
      expect(await state(o)).toMatchObject({ ...PAID_ONCE, finalEvents: 0 });
    });

    it('finishes an admin\u2019s attribution that stopped before the order was settled, and keeps it an attribution', async () => {
      const o = await open('TON');
      // The customer sent less than the amount on screen: no invoice claims it.
      const invoice = await prisma.cryptoInvoice.findUnique({ where: { invoiceId: o.invoiceId } });
      sendOnTon({ ...o, amountRaw: invoice!.baseAmountRaw });
      await watcher.poll();
      await runProcessor();
      const transfer = await prisma.cryptoTransfer.findFirst({ where: { txHash: o.txHash } });
      expect(transfer).toMatchObject({ status: 'unmatched', suggestedInvoiceId: invoice!.id });
      chain.ton = [];

      // The attribution is recorded; the process stops before the transition.
      const orchestrator = app.get(PaymentOrchestratorService);
      jest
        .spyOn(orchestrator, 'applyStateTransition')
        .mockRejectedValueOnce(new Error('stopped before the transition'));
      asAdmin();
      await http()
        .post(`/v1/admin/crypto/transfers/${transfer!.id}/assign`)
        .send({ invoiceId: invoice!.id, note: 'checked on the explorer' })
        .expect(500);
      expect(await state(o)).toMatchObject({
        order: 'created',
        intent: 'created',
        invoice: 'paid',
        transfers: ['matched:final'],
        grants: 0,
      });
      // It cannot be attributed a second time, so nothing else would finish it.
      await http()
        .post(`/v1/admin/crypto/transfers/${transfer!.id}/assign`)
        .send({ invoiceId: invoice!.id })
        .expect(409);

      expect((await watcher.poll()).resumed).toBe(1);
      await runProcessor();
      await expectPaidOnceAndStable(o);
      const intent = await prisma.paymentIntent.findUnique({ where: { id: o.intentId } });
      expect((intent!.snapshot as any).observedTransfer).toMatchObject({
        manual: true,
        validated: true,
      });
    });

    it('lists, and does not touch, an invoice claimed by a transaction the books have no row for', async () => {
      const o = await open('TON');
      // What a process stopped inside the ledger used to leave, before the
      // claim and the row became one transaction.
      await prisma.cryptoInvoice.update({
        where: { invoiceId: o.invoiceId },
        data: { status: 'paid', txHash: o.txHash, paidAt: new Date() },
      });

      expect(await strandedState(o)).toBe('no_transfer_row');
      expect((await watcher.poll()).resumed).toBe(0);
      expect(await state(o)).toMatchObject({ order: 'created', intent: 'created', finalEvents: 0 });
      expect(await strandedState(o)).toBe('no_transfer_row');
    });

    it('settles late a payment that was closed before its stranded transfer was resumed', async () => {
      const o = await open('TON');
      sendOnTon(o);
      jest
        .spyOn(webhooks, 'storeWebhookEvent')
        .mockRejectedValueOnce(new Error('stopped before the event'));
      await watcher.poll();
      chain.ton = [];
      // Something else closed the attempt in the meantime.
      await prisma.paymentIntent.update({ where: { id: o.intentId }, data: { status: 'expired' } });

      expect((await watcher.poll()).resumed).toBe(1);
      await runProcessor();
      await expectPaidOnceAndStable(o);
    });
  });

  describe('a transfer seen first and final later (Ethereum)', () => {
    const required = BigInt(CHAINS.ETH.confirmations);

    /** One poll sees the transfer with one confirmation; the order opens, nothing is granted. */
    const seen = async () => {
      const o = await open('ETH');
      sendOnEth(o, chain.evm.latest);
      await watcher.poll();
      await runProcessor();
      expect(await state(o)).toMatchObject({
        intent: 'opened',
        invoice: 'confirming',
        transfers: ['matched:seen'],
        grants: 0,
        finalEvents: 0,
      });
      return o;
    };

    const deepen = () => {
      chain.evm.latest += required;
    };

    it('settles when nothing is cut short', async () => {
      const o = await seen();
      deepen();
      await watcher.poll();
      await runProcessor();
      await expectPaidOnceAndStable(o);
    });

    it('a final transfer on an invoice left confirming is finished', async () => {
      const o = await seen();
      // What a process stopped between the two writes used to leave behind.
      await prisma.cryptoTransfer.updateMany({
        where: { txHash: o.txHash },
        data: { isFinal: true, confirmations: Number(required) },
      });
      chain.evm.logs = [];
      expect(await state(o)).toMatchObject({ invoice: 'confirming', transfers: ['matched:final'] });
      expect(await strandedState(o)).toBe('no_final_event');

      expect((await watcher.poll()).resumed).toBe(1);
      await runProcessor();
      await expectPaidOnceAndStable(o);
    });

    it('stopped after the transfer became final, before it is on the payment', async () => {
      const o = await seen();
      deepen();
      jest.spyOn(adapter, 'attach').mockRejectedValueOnce(new Error('stopped before attach'));
      await watcher.poll();
      await runProcessor();

      expect(await state(o)).toMatchObject({
        order: 'open',
        intent: 'opened',
        invoice: 'paid',
        transfers: ['matched:final'],
        grants: 0,
        finalEvents: 0,
      });
      // The payment still carries the first sighting, which pays nothing.
      const intent = await prisma.paymentIntent.findUnique({ where: { id: o.intentId } });
      expect((intent!.snapshot as any).observedTransfer.isFinal).toBe(false);
      expect(await strandedState(o)).toBe('no_final_event');

      chain.evm.logs = [];
      expect((await watcher.poll()).resumed).toBe(1);
      await runProcessor();
      await expectPaidOnceAndStable(o);
    });

    it('stopped after the final transfer is on the payment, before the event is stored', async () => {
      const o = await seen();
      deepen();
      jest
        .spyOn(webhooks, 'storeWebhookEvent')
        .mockRejectedValueOnce(new Error('stopped before the event'));
      await watcher.poll();
      await runProcessor();
      expect(await state(o)).toMatchObject({
        order: 'open',
        invoice: 'paid',
        transfers: ['matched:final'],
        grants: 0,
        finalEvents: 0,
      });

      chain.evm.logs = [];
      expect((await watcher.poll()).resumed).toBe(1);
      await runProcessor();
      await expectPaidOnceAndStable(o);
    });

    it('does not move past blocks whose transfers it could not record', async () => {
      const o = await open('ETH');
      const cursor = () =>
        prisma.cryptoScanCursor.findFirst({ where: { chain: 'ETH', token: 'USDC' } });

      // A poll with nothing to report sets where the scanner has read to.
      await watcher.poll();
      const start = (await cursor())!.lastBlock;
      expect(start).toBe(chain.evm.latest);

      // The transfer is mined, and by the time it is read it is far deeper than
      // the tail every poll reads again.
      const block = chain.evm.latest + 1n;
      chain.evm.latest += required * 10n;
      sendOnEth(o, block);
      jest.spyOn(adapter, 'ingest').mockRejectedValueOnce(new Error('stopped before the ledger'));
      await watcher.poll();

      expect((await cursor())!.lastBlock).toBe(start);
      expect(await state(o)).toMatchObject({ invoice: 'awaiting', transfers: [] });

      // So the next poll reads that block again.
      await watcher.poll();
      await runProcessor();
      expect((await cursor())!.lastBlock).toBe(chain.evm.latest);
      await expectPaidOnceAndStable(o);
    });
  });
});

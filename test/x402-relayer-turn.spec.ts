/**
 * The relayer sends one transaction at a time, and nobody holds a database
 * connection while it does.
 *
 * `submitWith` used to be one transaction: an advisory lock, the broadcast
 * (up to 45 s), the record. Every claim waiting for the lock held a pool
 * connection for as long as the sends ahead of it took, out of the one pool
 * of 20 that every request shares. It is now three steps: take the turn (the
 * claim becomes `sending`, in a short transaction that also reads the day's
 * fees), send with no connection held, record.
 *
 * Against the real database, with a pool of 5 and more submits than that.
 * The chain is a function here: what matters is when it is called, with what
 * figure for the day's spend, and what the rows say when the process stops
 * at each point.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { X402Error } from '../src/adapters/crypto/x402/protocol';
import {
  ClaimNotSendable,
  SendTimedOut,
  Settlements,
  SubmitLine,
} from '../src/adapters/crypto/x402/settlements';

const URL_BASE =
  process.env.TEST_DATABASE_URL ||
  'postgresql://postgres:postgres@localhost:5433/inite_billing_test?schema=billing';
const POOL = 5;
const APPLICATION = `relayer-turn-${process.pid}`;
const FEE = 1_000n;

jest.setTimeout(60_000);

function clientUrl(application: string): string {
  const url = new URL(URL_BASE);
  url.searchParams.set('connection_limit', String(POOL));
  url.searchParams.set('application_name', application);
  return url.toString();
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const hash = () => `0x${randomBytes(32).toString('hex')}` as `0x${string}`;

describe('the relayer’s turn', () => {
  // Two clients stand for two processes of the application, each with its pool.
  const prisma = new PrismaClient({ datasources: { db: { url: clientUrl(APPLICATION) } } }) as any;
  const other = new PrismaClient({ datasources: { db: { url: clientUrl(APPLICATION) } } }) as any;
  const observer = new PrismaClient({
    datasources: { db: { url: clientUrl(`${APPLICATION}-observer`) } },
  });

  /** A process: its own line of submits, as `PROCESS_LINE` is in production. */
  const processOn = (db: any, timing: any = {}) => new Settlements(db, new SubmitLine(), timing);

  beforeEach(async () => {
    await prisma.x402Payment.deleteMany({});
  });
  afterAll(async () => {
    await prisma.x402Payment.deleteMany({});
    await Promise.all([prisma.$disconnect(), other.$disconnect(), observer.$disconnect()]);
  });

  const authorization = () => ({
    payer: `0x${randomBytes(20).toString('hex')}`,
    nonce: `0x${randomBytes(32).toString('hex')}`,
    valueRaw: '20000',
    validBefore: BigInt(Math.floor(Date.now() / 1000) + 600),
  });

  async function claim(settlements: Settlements, purpose?: any) {
    const a = authorization();
    const taken = await settlements.claimAuthorization(
      a,
      purpose ?? { orderId: randomUUID(), invoiceId: `inv-${randomUUID()}` },
    );
    if (!taken.claimed) throw new Error('the claim was not taken');
    return { id: taken.row.id, authorization: a };
  }

  const row = (id: string) => prisma.x402Payment.findUnique({ where: { id } });
  const rows = () => prisma.x402Payment.findMany({ orderBy: { createdAt: 'asc' } });

  /** Connections of the application that are inside a transaction or waiting for a lock. */
  async function heldConnections(): Promise<number> {
    const result = await observer.$queryRaw<Array<{ n: bigint }>>`
      SELECT count(*) AS n FROM pg_stat_activity
      WHERE application_name = ${APPLICATION}
        AND (state LIKE 'idle in transaction%' OR wait_event_type = 'Lock')`;
    return Number(result[0].n);
  }

  /** Puts a claim's last change `seconds` into the past, as if its process had stopped then. */
  const age = (id: string, seconds: number) =>
    prisma.$executeRaw`
      UPDATE billing.x402_payments
      SET updated_at = now() - make_interval(secs => ${seconds}) WHERE id = ${id}::uuid`;

  /**
   * A chain that takes `ms` per transaction and keeps count: how many sends
   * were in flight at once, what each was told the day's spend was, and how
   * many connections the application held meanwhile.
   */
  function chain(ms: number, dailyBudget = 10n ** 18n) {
    const seen = { inFlight: 0, most: 0, spent: [] as bigint[], sent: 0, held: [] as number[] };
    const send = async (spent: bigint) => {
      seen.inFlight++;
      seen.most = Math.max(seen.most, seen.inFlight);
      seen.spent.push(spent);
      try {
        seen.held.push(await heldConnections());
        await sleep(ms);
        // The relayer's own check, on the figure it was given.
        if (spent + FEE > dailyBudget) {
          throw new X402Error('fee_budget_exhausted', 'x402 settlement is paused for now');
        }
        seen.sent++;
        return { hash: hash(), maxCostWei: FEE };
      } finally {
        seen.inFlight--;
      }
    };
    return { seen, send };
  }

  describe('many submits at once', () => {
    it('sends one at a time, and holds no connection while it sends', async () => {
      const settlements = processOn(prisma);
      const { seen, send } = chain(60);
      const claims = await Promise.all(Array.from({ length: 20 }, () => claim(settlements)));

      // Four times the pool. Each used to hold a connection until its turn.
      const hashes = await Promise.all(
        claims.map((c) => settlements.submitWith(c.id, 20_000n, send)),
      );

      expect(seen.most).toBe(1);
      expect(seen.sent).toBe(20);
      expect(Math.max(...seen.held)).toBe(0);
      const after = await rows();
      expect(after.map((r: any) => r.status)).toEqual(Array(20).fill('submitted'));
      expect(new Set(after.map((r: any) => r.txHash))).toEqual(new Set(hashes));
      // Each send was told about every one before it and nothing else.
      expect(seen.spent).toEqual(Array.from({ length: 20 }, (_, i) => BigInt(i) * FEE));
    });

    it('answers other queries on the same pool while sends are queued', async () => {
      const settlements = processOn(prisma);
      const { send } = chain(800);
      // One more than the pool: as one transaction each, they filled it.
      const claims = await Promise.all(Array.from({ length: POOL + 1 }, () => claim(settlements)));
      const submits = Promise.all(claims.map((c) => settlements.submitWith(c.id, 1n, send)));

      await sleep(200); // the first send is in flight, five are waiting
      const started = Date.now();
      await Promise.all(Array.from({ length: POOL * 2 }, () => prisma.$queryRaw`SELECT 1`));
      // No connection comes free before the first send ends, 600 ms from now.
      expect(Date.now() - started).toBeLessThan(400);

      await submits;
    });

    it('from two processes: still one at a time, and the day’s budget is not passed', async () => {
      const a = processOn(prisma);
      const b = processOn(other);
      // Room for twelve sends; twenty are asked for.
      const { seen, send } = chain(30, 12n * FEE);
      const claims = await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          claim(i % 2 ? a : b).then((c) => ({ ...c, by: i % 2 ? a : b })),
        ),
      );

      const results = await Promise.allSettled(
        claims.map((c) => c.by.submitWith(c.id, 20_000n, send)),
      );

      expect(seen.most).toBe(1);
      // At most the other process asking, for a few statements, whether the
      // turn is free: one connection, however many submits are waiting.
      expect(Math.max(...seen.held)).toBeLessThanOrEqual(1);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(12);
      const refused = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
      expect(refused.map((r) => r.reason.reason)).toEqual(Array(8).fill('fee_budget_exhausted'));

      const after = await rows();
      // The eight refused claims are released: nothing of theirs was sent.
      expect(after).toHaveLength(12);
      expect(after.every((r: any) => r.status === 'submitted')).toBe(true);
      const fees = after.reduce((sum: bigint, r: any) => sum + BigInt(r.feeWei), 0n);
      expect(fees).toBe(12n * FEE);
      // No send was priced on a figure that left out an earlier one.
      const allowed = seen.spent.filter((s) => s + FEE <= 12n * FEE);
      expect(allowed).toEqual(Array.from({ length: 12 }, (_, i) => BigInt(i) * FEE));
    });

    it('releases a claim whose turn does not come, having sent nothing', async () => {
      const slow = processOn(prisma);
      const impatient = processOn(other, { turnWaitMs: 300 });
      const { send } = chain(1_200);
      const first = await claim(slow);
      const second = await claim(impatient);
      const waiting = jest.fn(async () => ({ hash: hash(), maxCostWei: FEE }));

      const sending = slow.submitWith(first.id, 1n, send);
      await sleep(100);
      await expect(impatient.submitWith(second.id, 1n, waiting)).rejects.toMatchObject({
        reason: 'relayer_busy',
      });

      expect(waiting).not.toHaveBeenCalled();
      expect(await row(second.id)).toBeNull();
      // The authorization is the payer's again.
      expect(
        (
          await impatient.claimAuthorization(second.authorization, {
            orderId: randomUUID(),
            invoiceId: 'again',
          })
        ).claimed,
      ).toBe(true);
      await sending;
      expect((await row(first.id)).status).toBe('submitted');
    });
  });

  describe('a refusal before anything is sent', () => {
    it('releases the claim and passes the turn on at once', async () => {
      const settlements = processOn(prisma);
      const refused = await claim(settlements);
      const next = await claim(settlements);

      await expect(
        settlements.submitWith(refused.id, 1n, async () => {
          throw new X402Error('settlement_would_fail', 'refused on chain');
        }),
      ).rejects.toBeInstanceOf(X402Error);
      expect(await row(refused.id)).toBeNull();

      await settlements.submitWith(next.id, 1n, chain(1).send);
      expect((await row(next.id)).status).toBe('submitted');
    });

    it('does not send a claim that was released, or one that was already sent', async () => {
      const settlements = processOn(prisma);
      const send = jest.fn(async () => ({ hash: hash(), maxCostWei: FEE }));
      const released = await claim(settlements);
      await settlements.release(released.id);
      const done = await claim(settlements);
      const first = await settlements.submitWith(done.id, 1n, send);

      await expect(settlements.submitWith(released.id, 1n, send)).rejects.toBeInstanceOf(
        ClaimNotSendable,
      );
      await expect(settlements.submitWith(done.id, 1n, send)).rejects.toBeInstanceOf(
        ClaimNotSendable,
      );

      expect(send).toHaveBeenCalledTimes(1);
      expect(await row(done.id)).toMatchObject({ status: 'submitted', txHash: first });
    });
  });

  describe('the database does not answer when the turn is asked for', () => {
    it('releases the claim as busy: nothing was sent, so it is not kept as failed', async () => {
      let down = true;
      const flaky = new Proxy(prisma, {
        get(target, prop) {
          if (prop !== '$transaction' || !down) return target[prop];
          return () => Promise.reject(new Error('Timed out fetching a new connection'));
        },
      });
      const settlements = processOn(flaky, { turnWaitMs: 300 });
      const c = await claim(settlements);
      const send = jest.fn(async () => ({ hash: hash(), maxCostWei: FEE }));

      await expect(settlements.submitWith(c.id, 1n, send)).rejects.toMatchObject({
        reason: 'relayer_busy',
      });
      expect(send).not.toHaveBeenCalled();
      expect(await row(c.id)).toBeNull();

      // Back within the wait: the claim is sent.
      const again = await claim(settlements);
      setTimeout(() => (down = false), 100);
      await settlements.submitWith(again.id, 1n, send);
      expect((await row(again.id)).status).toBe('submitted');
    });
  });

  describe('the process stops', () => {
    /**
     * A process that can be stopped: from `stop()` on, none of its writes to
     * the claims reaches the database, as none would from a process that is
     * gone. The send it was in then fails with nobody left to record that.
     */
    function mortal() {
      let stopped = false;
      const db = new Proxy(prisma, {
        get(target, prop) {
          if (prop !== 'x402Payment') return target[prop];
          return new Proxy(target.x402Payment, {
            get(model, method) {
              const real = model[method].bind(model);
              const writes = ['update', 'updateMany', 'delete', 'deleteMany'];
              if (!writes.includes(String(method))) return real;
              return (args: any) => (stopped ? Promise.reject(new Error('gone')) : real(args));
            },
          });
        },
      });
      const stop = () => {
        stopped = true;
        throw new Error('the process stopped');
      };
      return { settlements: processOn(db), stop };
    }

    it('before it sends: the claim is kept as failed after the lease, and the next one goes', async () => {
      const { settlements: dead, stop } = mortal();
      const alive = processOn(other, { turnWaitMs: 400 });
      const stuck = await claim(dead);
      // It took the turn and stopped before anything went to the network.
      await expect(dead.submitWith(stuck.id, 1n, async () => stop())).rejects.toThrow();
      expect((await row(stuck.id)).status).toBe('sending');

      // Within the lease the turn is still its own: nobody sends alongside it.
      const early = await claim(alive);
      const send = jest.fn(async () => ({ hash: hash(), maxCostWei: FEE }));
      await expect(alive.submitWith(early.id, 1n, send)).rejects.toMatchObject({
        reason: 'relayer_busy',
      });
      expect(send).not.toHaveBeenCalled();

      // A minute later it is taken to have stopped.
      await age(stuck.id, 61);
      const next = await claim(alive);
      await alive.submitWith(next.id, 1n, send);

      expect(send).toHaveBeenCalledTimes(1);
      expect(await row(next.id)).toMatchObject({ status: 'submitted' });
      expect(await row(stuck.id)).toMatchObject({ status: 'failed', txHash: null, feeWei: null });
      // Its authorization stays claimed: it is not sent a second time.
      expect(
        (
          await alive.claimAuthorization(stuck.authorization, {
            orderId: randomUUID(),
            invoiceId: 'x',
          })
        ).claimed,
      ).toBe(false);
    });

    it('after it sent, before it recorded: the sweep reads the chain and finds it paid', async () => {
      const serverId = randomUUID();
      const purpose = {
        mcpServerId: serverId,
        callKey: `u:${randomUUID()}`,
        fingerprint: 'f'.repeat(64),
      };
      const { settlements: dead, stop } = mortal();
      const stuck = await claim(dead, purpose);
      let broadcast = false;
      await expect(
        dead.submitWith(stuck.id, 20_000n, async () => {
          broadcast = true; // on the network; the process stops before it records
          return stop();
        }),
      ).rejects.toThrow();
      expect(broadcast).toBe(true);
      expect(await row(stuck.id)).toMatchObject({ status: 'sending', txHash: null });

      const relayer: any = {
        exactUsed: jest.fn(async () => true),
        uptoUsed: jest.fn(async () => false),
        receipt: jest.fn(),
      };
      const sweep = processOn(other);
      // Inside the lease the sweep leaves it alone.
      expect(await sweep.reconcileCalls(relayer, 0)).toBe(0);
      await age(stuck.id, 61);
      expect(await sweep.reconcileCalls(relayer, 0)).toBe(1);

      expect(await row(stuck.id)).toMatchObject({ status: 'mined', settledRaw: '20000' });
    });

    it('after it sent, before it recorded, nonce still unspent: failed, claim kept, turn free', async () => {
      const purpose = {
        mcpServerId: randomUUID(),
        callKey: `u:${randomUUID()}`,
        fingerprint: 'f'.repeat(64),
      };
      const { settlements: dead, stop } = mortal();
      const stuck = await claim(dead, purpose);
      await expect(dead.submitWith(stuck.id, 1n, async () => stop())).rejects.toThrow();
      await age(stuck.id, 61);

      const relayer: any = { exactUsed: async () => false, uptoUsed: async () => false };
      expect(await processOn(other).reconcileCalls(relayer, 0)).toBe(1);

      expect(await row(stuck.id)).toMatchObject({ status: 'failed' });
      const next = await claim(processOn(other));
      await processOn(other).submitWith(next.id, 1n, chain(1).send);
      expect((await row(next.id)).status).toBe('submitted');
    });
  });

  describe('the record of a send', () => {
    /** The client, with the write of `submitted` failing `times` times. */
    function failingRecord(times: number) {
      let left = times;
      return new Proxy(prisma, {
        get(target, prop) {
          if (prop !== 'x402Payment') return target[prop];
          return new Proxy(target.x402Payment, {
            get(model, method) {
              if (method !== 'update') return model[method].bind(model);
              return (args: any) => {
                if (args.data.status === 'submitted' && left > 0) {
                  left--;
                  return Promise.reject(new Error('connection lost'));
                }
                return model.update(args);
              };
            },
          });
        },
      });
    }

    it('is tried again when the write fails: the hash of a sent transaction is not lost', async () => {
      const settlements = processOn(failingRecord(2));
      const c = await claim(settlements);
      const sent = await settlements.submitWith(c.id, 7n, chain(1).send);
      expect(await row(c.id)).toMatchObject({
        status: 'submitted',
        txHash: sent,
        feeWei: FEE.toString(),
        settledRaw: '7',
      });
    });

    it('keeps the hash and the fee with the failure when the write never takes', async () => {
      const settlements = processOn(failingRecord(3));
      const c = await claim(settlements);
      const { seen, send } = chain(1);

      await expect(settlements.submitWith(c.id, 7n, send)).rejects.toThrow('connection lost');

      const failed = await row(c.id);
      expect(failed).toMatchObject({ status: 'failed', feeWei: FEE.toString() });
      expect(failed.txHash).toMatch(/^0x[0-9a-f]{64}$/);
      // The turn is free, and the next send counts that fee.
      const next = await claim(settlements);
      await processOn(prisma).submitWith(next.id, 1n, send);
      expect(seen.spent).toEqual([0n, FEE]);
    });

    it('a send that answers after it was given up on is recorded when it answers', async () => {
      const settlements = processOn(prisma, { sendTimeoutMs: 100 });
      const c = await claim(settlements);
      const late = hash();

      await expect(
        settlements.submitWith(c.id, 9n, async () => {
          await sleep(400);
          return { hash: late, maxCostWei: FEE };
        }),
      ).rejects.toBeInstanceOf(SendTimedOut);
      // Unknown for now: kept, and the turn has passed on.
      expect(await row(c.id)).toMatchObject({ status: 'failed', txHash: null });

      await sleep(500);
      expect(await row(c.id)).toMatchObject({ status: 'submitted', txHash: late, settledRaw: '9' });
    });
  });
});

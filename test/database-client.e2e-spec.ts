/**
 * The booted application holds one database client, and closing the
 * application closes it. The static half of this is
 * test/single-database-client.spec.ts; this half asks the container and the
 * database server.
 */
import { INestApplication } from '@nestjs/common';
import { ModulesContainer } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import { PrismaService } from '../src/common/services/prisma.service';
import { TestAppModule } from './test-app.module';

const APPLICATION_NAME = `billing-one-client-${process.pid}`;
/** An advisory lock of this run only: the burst's queries wait on it. */
const GATE = 7_300_000 + (process.pid % 100_000);
/**
 * How long the server is given to show a state that is on its way. Nothing
 * here waits this long unless it is about to fail.
 */
const DEADLINE_MS = 20_000;

describe('one database client (booted application)', () => {
  let app: INestApplication;
  let observer: PrismaClient;
  const original = process.env.DATABASE_URL!;

  /** The server's processes for the application's connections. */
  const backends = async (): Promise<number[]> => {
    const rows = await observer.$queryRaw<Array<{ pid: number }>>`
      SELECT pid FROM pg_stat_activity WHERE application_name = ${APPLICATION_NAME}`;
    return rows.map((row) => row.pid);
  };
  const connections = async (): Promise<number> => (await backends()).length;

  /**
   * Read until `done`. What is read is the server's view, and the server
   * gets there in its own time: a connection being opened is not listed yet,
   * and a closed one is listed until its process has gone. So a state that
   * is on its way is waited for, never read once at a moment picked by a
   * timer.
   */
  async function until<T>(read: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
    const deadline = Date.now() + DEADLINE_MS;
    for (;;) {
      const value = await read();
      if (done(value) || Date.now() > deadline) return value;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  beforeAll(async () => {
    observer = new PrismaClient({ datasources: { db: { url: original } } });
    // The application's connections carry a name the observer's do not.
    const named = new URL(original);
    named.searchParams.set('application_name', APPLICATION_NAME);
    process.env.DATABASE_URL = named.toString();
    const moduleRef = await Test.createTestingModule({ imports: [TestAppModule] }).compile();
    app = moduleRef.createNestApplication();
    await app.init();
  });

  afterAll(async () => {
    process.env.DATABASE_URL = original;
    await observer.$disconnect();
  });

  it('every module is given the same PrismaService', () => {
    const instances = new Set<unknown>();
    let providers = 0;
    for (const moduleRef of app.get(ModulesContainer).values()) {
      const wrapper = moduleRef.providers.get(PrismaService);
      if (!wrapper) continue;
      providers += 1;
      instances.add(wrapper.instance);
    }
    expect(providers).toBe(1);
    expect(instances.size).toBe(1);
  });

  it('holds no more than its pool, however many queries wait', async () => {
    const limit = Number(new URL(process.env.DATABASE_URL!).searchParams.get('connection_limit'));
    expect(limit).toBeGreaterThan(0);

    // Booted: the client is connected, and one pool is all there is. Not
    // "exactly one connection": the application's schedulers run in this
    // test too, and a tick that makes two queries at once opens a second.
    const booted = await connections();
    expect(booted).toBeGreaterThanOrEqual(1);
    expect(booted).toBeLessThanOrEqual(limit);

    const prisma = app.get(PrismaService);
    let burst: Promise<unknown> = Promise.resolve();
    // Four times the pool in queries that cannot finish until the gate
    // opens: each waits for a lock the observer holds. The pool is then full
    // for as long as it takes to look at it. They used to sleep 0.3 s and be
    // counted 150 ms in, which asked the server to have opened every
    // connection by then.
    const seen = await observer.$transaction(
      async (gate) => {
        await gate.$executeRaw`SELECT pg_advisory_xact_lock(${GATE}::bigint)`;
        burst = Promise.all(
          Array.from(
            { length: limit * 4 },
            () => prisma.$executeRaw`SELECT pg_advisory_xact_lock_shared(${GATE}::bigint)`,
          ),
        );
        // Not left unhandled if the gate fails first; it is awaited below.
        burst.catch(() => undefined);
        const full = await until(connections, (n) => n >= limit);
        // A pool that grew past its limit would still be opening connections
        // for the queries that wait: give it the time to show them.
        await new Promise((resolve) => setTimeout(resolve, 250));
        return { full, after: await connections() };
      },
      { timeout: DEADLINE_MS + 5_000 },
    );
    await burst;

    expect(seen).toEqual({ full: limit, after: limit });
  });

  it('closing the application closes the client', async () => {
    const open = await backends();
    expect(open.length).toBeGreaterThan(0);

    await app.close();

    // The client has closed its sockets by now. The server lists a
    // connection until its own process has gone, a moment later: read at
    // once, one or two were sometimes still there. So the ones that were
    // open are waited for, and none may be new: a client that was still
    // alive, or was opened again by something that ran after the close,
    // shows as a process that was not there before.
    const strangers: number[] = [];
    const left = await until(backends, (pids) => {
      strangers.push(...pids.filter((pid) => !open.includes(pid)));
      return pids.length === 0 || strangers.length > 0;
    });
    expect(strangers).toEqual([]);
    expect(left).toEqual([]);
    // And it stays closed: nothing connects once the application is down.
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(await backends()).toEqual([]);
  });
});

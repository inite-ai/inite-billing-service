import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { PrismaClient } from '@prisma/client';
import Redis from 'ioredis';
import {
  DEFAULT_TEST_DATABASE_URL,
  DEFAULT_TEST_REDIS_URL,
  ISOLATION_ENV,
  TestIsolation,
} from './helpers/isolation';

/** Clones of a run that was killed before its teardown are dropped after this long. */
const STALE_AFTER_MS = 6 * 60 * 60 * 1000;
/** How long a Redis database stays claimed if the run never releases it. */
const REDIS_CLAIM_TTL_SECONDS = 2 * 60 * 60;
export const REDIS_CLAIM_PREFIX = 'billing-test:redis-db:';

/** A client on the server's maintenance database: nothing may be connected to a template. */
export function adminClient(baseUrl: string): PrismaClient {
  const url = new URL(baseUrl);
  url.pathname = '/postgres';
  url.searchParams.delete('schema');
  return new PrismaClient({ datasources: { db: { url: url.toString() } } });
}

function databaseName(baseUrl: string): string {
  return decodeURIComponent(new URL(baseUrl).pathname.replace(/^\//, ''));
}

/**
 * The pool of each client a suite opens: the application's one
 * (src/common/database/pool.ts would give it 20) and the `PrismaClient` an
 * integration suite builds for itself, which Prisma would size by the machine
 * (2 x cores + 1). Five is the pool Prisma gives a two-core machine, and
 * small enough that a transaction which asks the pool for a second
 * connection is noticed here first. A URL that sets its own limit keeps it.
 */
const CONNECTION_LIMIT = 5;

function withDatabase(baseUrl: string, database: string): string {
  const url = new URL(baseUrl);
  url.pathname = `/${database}`;
  if (!url.searchParams.has('connection_limit')) {
    url.searchParams.set('connection_limit', String(CONNECTION_LIMIT));
  }
  return url.toString();
}

/** Identifiers here are built from the base name and [0-9a-z_], never from input. */
const quoted = (name: string) => `"${name.replace(/"/g, '""')}"`;

async function dropStaleClones(admin: PrismaClient, base: string): Promise<void> {
  const rows = await admin.$queryRawUnsafe<Array<{ datname: string }>>(
    `SELECT datname FROM pg_database WHERE datname LIKE $1`,
    `${base.replace(/[\\%_]/g, '\\$&')}\\_j%`,
  );
  for (const { datname } of rows) {
    const stamp = /^_j([0-9a-z]{8})[0-9a-f]{4}_w\d+$/.exec(datname.slice(base.length));
    if (!stamp || Date.now() - parseInt(stamp[1], 36) < STALE_AFTER_MS) continue;
    await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS ${quoted(datname)} WITH (FORCE)`);
  }
}

/**
 * One database per worker. The first is a copy of the migrated test database
 * (the one `TEST_DATABASE_URL` names, which no test writes to any more); the
 * rest are copies of the first. Postgres refuses to copy a database somebody
 * is connected to, so when the test database is open elsewhere, or is not
 * there at all, the first is built from the migrations instead.
 */
async function createDatabases(
  baseUrl: string,
  runId: string,
  workers: number,
): Promise<Pick<TestIsolation, 'databaseUrls' | 'databases'> | undefined> {
  const admin = adminClient(baseUrl);
  try {
    await admin.$queryRawUnsafe('SELECT 1');
  } catch {
    // No Postgres: the suites that need none still run, as they always have.
    await admin.$disconnect().catch(() => undefined);
    console.warn('[test isolation] Postgres is not reachable; database suites will fail.');
    return undefined;
  }

  const base = databaseName(baseUrl);
  const databases: string[] = [];
  try {
    await dropStaleClones(admin, base);
    const first = `${base}_${runId}_w1`;
    databases.push(first);
    try {
      await admin.$executeRawUnsafe(`CREATE DATABASE ${quoted(first)} TEMPLATE ${quoted(base)}`);
    } catch {
      await admin.$executeRawUnsafe(`CREATE DATABASE ${quoted(first)}`);
      execFileSync(
        process.execPath,
        [require.resolve('prisma/build/index.js'), 'migrate', 'deploy'],
        {
          cwd: resolve(__dirname, '..'),
          env: { ...process.env, DATABASE_URL: withDatabase(baseUrl, first) },
          stdio: ['ignore', 'ignore', 'inherit'],
        },
      );
    }
    for (let worker = 2; worker <= workers; worker++) {
      const name = `${base}_${runId}_w${worker}`;
      databases.push(name);
      await admin.$executeRawUnsafe(`CREATE DATABASE ${quoted(name)} TEMPLATE ${quoted(first)}`);
    }
  } catch (error) {
    for (const name of databases) {
      await admin
        .$executeRawUnsafe(`DROP DATABASE IF EXISTS ${quoted(name)} WITH (FORCE)`)
        .catch(() => undefined);
    }
    throw error;
  } finally {
    await admin.$disconnect();
  }
  return { databases, databaseUrls: databases.map((name) => withDatabase(baseUrl, name)) };
}

/**
 * One Redis database per run. Idempotency keys, runtime settings and locks are
 * keyed by names the suites fix (`checkout:idem:<test user>:test-idempotency-key-123`),
 * so a second run on the same keyspace would be answered with the first run's
 * stored response. Database 0 only holds the claims; a URL that already names
 * a database is taken as the caller's choice and used as it is.
 */
async function claimRedisDatabase(
  baseUrl: string,
  runId: string,
): Promise<Pick<TestIsolation, 'redisUrl' | 'redisDb'>> {
  const url = new URL(baseUrl);
  if (/^\/\d+$/.test(url.pathname)) return { redisUrl: baseUrl };

  const redis = new Redis(baseUrl, {
    lazyConnect: true,
    maxRetriesPerRequest: 1,
    connectTimeout: 2000,
    retryStrategy: () => null,
  });
  redis.on('error', () => undefined);
  try {
    await redis.connect();
  } catch {
    // No Redis: as with Postgres, the suites that need none still run.
    redis.disconnect();
    console.warn('[test isolation] Redis is not reachable; suites that need it will fail.');
    return {};
  }
  try {
    const [, count] = (await redis.config('GET', 'databases')) as string[];
    for (let db = 1; db < Number(count); db++) {
      const claimed = await redis.set(
        `${REDIS_CLAIM_PREFIX}${db}`,
        runId,
        'EX',
        REDIS_CLAIM_TTL_SECONDS,
        'NX',
      );
      if (claimed !== 'OK') continue;
      await redis.select(db);
      await redis.flushdb();
      url.pathname = `/${db}`;
      return { redisUrl: url.toString(), redisDb: db };
    }
    throw new Error(
      `[test isolation] all ${Number(count) - 1} Redis databases at ${url.host} are claimed by ` +
        `other test runs. Wait for one to finish, or name a database in TEST_REDIS_URL.`,
    );
  } finally {
    redis.disconnect();
  }
}

export default async function globalSetup(globalConfig: { maxWorkers: number }): Promise<void> {
  const databaseUrl = process.env.TEST_DATABASE_URL || DEFAULT_TEST_DATABASE_URL;
  const redisUrl = process.env.TEST_REDIS_URL || DEFAULT_TEST_REDIS_URL;
  // Sorts by start time, which is what lets a later run recognise a stale clone.
  const runId = `j${Date.now().toString(36).padStart(8, '0')}${randomBytes(2).toString('hex')}`;

  const created = await createDatabases(databaseUrl, runId, Math.max(1, globalConfig.maxWorkers));
  const isolation: TestIsolation = {
    runId,
    databaseUrls: created?.databaseUrls ?? [],
    databases: created?.databases ?? [],
  };
  // Published before Redis is claimed, so the teardown drops the databases
  // even when the claim throws.
  process.env[ISOLATION_ENV] = JSON.stringify(isolation);
  Object.assign(isolation, await claimRedisDatabase(redisUrl, runId));
  process.env[ISOLATION_ENV] = JSON.stringify(isolation);
}

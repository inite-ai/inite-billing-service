/**
 * What one jest worker owns for the length of a run.
 *
 * Every suite used to share one Postgres database and one Redis keyspace.
 * `cleanupTestData` empties whole tables, and a dozen suites do the same with
 * their own `deleteMany({})`, so two workers on one database (jest without
 * `--runInBand`, or two runs started side by side) deleted each other's rows
 * mid-assertion. `credit-ledger-idempotency.spec.ts` repeats a revocation of 20
 * credits and expects it to be recognised by its `credit_usages` row; another
 * suite's cleanup removed that row in between, the revocation was applied a
 * second time, and the balance read 75 instead of 95.
 *
 * `test/global-setup.ts` gives each worker its own database, each run its own
 * Redis database, and writes the result here for the workers to read.
 */
export const ISOLATION_ENV = 'BILLING_TEST_ISOLATION';

export const DEFAULT_TEST_DATABASE_URL =
  'postgresql://postgres:postgres@localhost:5433/inite_billing_test?schema=billing';
export const DEFAULT_TEST_REDIS_URL = 'redis://localhost:6381';

export interface TestIsolation {
  runId: string;
  /** One URL per worker; worker `n` (JEST_WORKER_ID, from 1) uses index `n - 1`. */
  databaseUrls: string[];
  /** The databases this run created, to be dropped when it ends. */
  databases: string[];
  /** The Redis URL of this run, with the database index it claimed. */
  redisUrl?: string;
  /** The claimed index, when this run claimed one (and so must release it). */
  redisDb?: number;
}

export function readIsolation(): TestIsolation | undefined {
  const raw = process.env[ISOLATION_ENV];
  return raw ? (JSON.parse(raw) as TestIsolation) : undefined;
}

function workerId(): number {
  return Number(process.env.JEST_WORKER_ID) || 1;
}

/** The database of the worker this code runs in; undefined when the run is not isolated. */
export function workerDatabaseUrl(): string | undefined {
  return readIsolation()?.databaseUrls[workerId() - 1];
}

/** The Redis URL of this run; undefined when the run is not isolated. */
export function runRedisUrl(): string | undefined {
  return readIsolation()?.redisUrl;
}

/**
 * The BullMQ key prefix of this worker. Queues are named, not keyed by
 * database, so without a prefix of its own an app in one worker takes the jobs
 * an app in another worker enqueued, looks the row up in its own database and
 * fails with "Webhook event not found".
 */
export function workerBullPrefix(): string {
  const isolation = readIsolation();
  return isolation ? `bull-${isolation.runId}-w${workerId()}` : 'bull';
}

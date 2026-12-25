import Redis from 'ioredis';
import { adminClient, REDIS_CLAIM_PREFIX } from './global-setup';
import {
  DEFAULT_TEST_DATABASE_URL,
  DEFAULT_TEST_REDIS_URL,
  readIsolation,
} from './helpers/isolation';

/** Drops what `global-setup.ts` created for this run, and nothing else. */
export default async function globalTeardown(): Promise<void> {
  const isolation = readIsolation();
  if (!isolation) return;

  if (isolation.databases.length > 0) {
    const admin = adminClient(process.env.TEST_DATABASE_URL || DEFAULT_TEST_DATABASE_URL);
    try {
      for (const name of isolation.databases) {
        // FORCE: with --forceExit a suite may still hold a connection open.
        await admin.$executeRawUnsafe(
          `DROP DATABASE IF EXISTS "${name.replace(/"/g, '""')}" WITH (FORCE)`,
        );
      }
    } finally {
      await admin.$disconnect();
    }
  }

  if (isolation.redisDb !== undefined) {
    const redis = new Redis(process.env.TEST_REDIS_URL || DEFAULT_TEST_REDIS_URL, {
      lazyConnect: true,
      maxRetriesPerRequest: 1,
      retryStrategy: () => null,
    });
    redis.on('error', () => undefined);
    try {
      await redis.connect();
      const claim = `${REDIS_CLAIM_PREFIX}${isolation.redisDb}`;
      // Only while the claim is still this run's: after its TTL another run may hold it.
      if ((await redis.get(claim)) === isolation.runId) {
        await redis.select(isolation.redisDb);
        await redis.flushdb();
        await redis.select(0);
        await redis.del(claim);
      }
    } catch {
      // The claim expires on its own.
    } finally {
      redis.disconnect();
    }
  }
}

/**
 * One Redis client for the whole application, BullMQ's own connections aside.
 *
 * Six services each built an ioredis client on the same `REDIS_URL` (cron
 * locks, checkout idempotency, metering's soft-cap notice, the recommendation
 * cache, the access store, the readiness probe), and four were never closed.
 * `RedisService` is provided by `RedisModule` (global) and by nothing else.
 *
 * The first two blocks need no Redis. The last two use the Redis of the test
 * run, and an address where nothing listens.
 */
import { readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { MODULE_METADATA } from '@nestjs/common/constants';
import Redis from 'ioredis';
import { AccessStore } from '../src/access/access-store';
import { AppModule } from '../src/app.module';
import { CheckoutService } from '../src/checkout/checkout.service';
import { DistributedLockService } from '../src/common/locks/distributed-lock.service';
import { RedisModule } from '../src/common/redis/redis.module';
import { REDIS_CLIENT_OPTIONS, RedisService } from '../src/common/redis/redis.service';
import { MeteringService } from '../src/credits/metering.service';
import { HealthService } from '../src/health/health.service';
import { RecommendationsService } from '../src/recommendations/recommendations.service';
import { modulesFrom, providersOf, sourceFiles } from './helpers/module-graph';
import { TestAppModule } from './test-app.module';

const service = (url?: string) => {
  const redis = new RedisService({ get: () => url } as any);
  jest.spyOn((redis as any).logger, 'warn').mockImplementation();
  return redis;
};

describe('one Redis client', () => {
  it('only RedisModule provides RedisService in the application', () => {
    expect(modulesFrom(AppModule).size).toBeGreaterThan(40);
    expect(providersOf(AppModule, RedisService)).toEqual([RedisModule.name]);
  });

  it('only RedisModule provides RedisService in the test application', () => {
    expect(providersOf(TestAppModule, RedisService)).toEqual([RedisModule.name]);
  });

  it('is global, and registered right after the database client', () => {
    // Global modules are shut down last, in reverse order of registration:
    // the Redis client goes after the HTTP server and the queue workers, and
    // just before the database client.
    expect(Reflect.getMetadata('__module:global__', RedisModule)).toBe(true);
    for (const root of [AppModule, TestAppModule]) {
      const names = (Reflect.getMetadata(MODULE_METADATA.IMPORTS, root) as any[]).map(
        (entry) => entry?.name ?? entry?.module?.name,
      );
      expect(names.indexOf('RedisModule')).toBe(names.indexOf('DatabaseModule') + 1);
    }
  });

  it('no source file builds a Redis client of its own', () => {
    const src = join(__dirname, '..', 'src');
    const offenders: string[] = [];
    for (const file of sourceFiles(src)) {
      const name = relative(src, file).split('\\').join('/');
      if (name === 'common/redis/redis.service.ts') continue;
      const text = readFileSync(file, 'utf8');
      // `import type Redis from 'ioredis'` names the type and builds nothing.
      if (/^import\s+(?!type\b)[^;]*from\s+'ioredis'/m.test(text)) {
        offenders.push(`${name}: imports ioredis`);
      }
      if (/new\s+(IO)?Redis(\.Cluster)?\s*\(|createClient\s*\(/.test(text)) {
        offenders.push(`${name}: builds a Redis client`);
      }
      if (/@Module\s*\(/.test(text) && /\bRedisService\b/.test(text)) {
        if (name !== 'common/redis/redis.module.ts') {
          offenders.push(`${name}: a module names RedisService`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});

describe('the options of that client', () => {
  it('opens nothing until asked, gives up after one retry, and waits 2 s at most', () => {
    expect(REDIS_CLIENT_OPTIONS).toEqual({
      lazyConnect: true,
      maxRetriesPerRequest: 1,
      connectTimeout: 2000,
      commandTimeout: 2000,
    });
  });

  it('is no client at all without REDIS_URL', () => {
    expect(service(undefined).client).toBeNull();
    expect(service('').client).toBeNull();
  });

  it('is the same client every time, with no socket before the first command', async () => {
    const redis = service(process.env.REDIS_URL);
    const client = redis.client!;
    expect(redis.client).toBe(client);
    expect(client.status).toBe('wait');
    // Closing a client that was never used opens no socket either.
    await redis.onApplicationShutdown();
    expect(client.status).toBe('end');
  });
});

describe('the client against a Redis that answers', () => {
  it('serves every consumer on one connection and is closed at shutdown', async () => {
    const redis = service(process.env.REDIS_URL);
    const name = `single-redis-${process.pid}-${Date.now()}`;
    await redis.client!.call('CLIENT', 'SETNAME', name);

    const lock = new DistributedLockService(redis);
    const store = new AccessStore(redis);
    const health = new HealthService({ $queryRaw: async () => [1] } as any, redis);
    expect(await lock.runWithLock(name, 5_000, async () => undefined)).toBe(true);
    await store.set(`${name}:k`, 'v');
    expect(await store.get(`${name}:k`)).toBe('v');
    expect((await health.check()).checks.redis.status).toBe('ok');
    await redis.client!.del(`${name}:k`);

    const observer = new Redis(process.env.REDIS_URL!);
    const named = async () =>
      ((await observer.call('CLIENT', 'LIST')) as string)
        .split('\n')
        .filter((line) => line.includes(`name=${name} `)).length;
    try {
      expect(await named()).toBe(1);
      await redis.onApplicationShutdown();
      expect(redis.client!.status).toBe('end');
      expect(await named()).toBe(0);
    } finally {
      await observer.quit();
    }
  });
});

/**
 * What each consumer does when Redis is away is its own, and did not change
 * when the six clients became one. Nothing listens on this port.
 */
describe('the consumers while Redis is down', () => {
  const DEAD = 'redis://127.0.0.1:6399';
  let redis: RedisService;
  beforeEach(() => {
    redis = service(DEAD);
  });
  afterEach(() => redis.onApplicationShutdown());

  const quiet = <T extends object>(target: T): T => {
    for (const level of ['warn', 'debug', 'error'] as const) {
      jest.spyOn((target as any).logger, level).mockImplementation();
    }
    return target;
  };

  it('a cron lock skips the tick: the body does not run', async () => {
    const lock = quiet(new DistributedLockService(redis));
    const body = jest.fn();
    expect(await lock.runWithLock('job', 60_000, body)).toBe(false);
    expect(body).not.toHaveBeenCalled();
  });

  it('checkout idempotency keeps the key in the process: one claim, the second in flight', async () => {
    const checkout: any = quiet(
      new CheckoutService(
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        { get: () => undefined } as any,
        redis,
      ),
    );
    expect(await checkout.idempotencyClaim('idem:k')).toEqual({ kind: 'claimed' });
    expect(await checkout.idempotencyClaim('idem:k')).toEqual({ kind: 'in_flight' });
    await checkout.idempotencySet('idem:k', { sessionId: 's' });
    expect(await checkout.idempotencyClaim('idem:k')).toEqual({
      kind: 'completed',
      value: { sessionId: 's' },
    });
  });

  it('the soft-cap notice is sent without its dedupe key', async () => {
    const notify = jest.fn().mockResolvedValue([]);
    const metering = quiet(new MeteringService({} as any, redis, { notify } as any));
    metering.emitSoftCapWarnings('u', [
      { quotaId: 'q', usagePct: 80, window: 'day', windowStart: new Date(), featureCode: 'f' },
    ] as any);
    // Fire-and-forget: the failed SET is caught and the loop goes on; the
    // notice of this window is the one thing lost, as before.
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(notify).not.toHaveBeenCalled();
    expect((metering as any).logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('Soft-cap warning failed'),
    );
  });

  it('recommendations are computed without the cache', async () => {
    const none = jest.fn().mockResolvedValue([]);
    const prisma: any = {
      order: { findMany: none },
      subscription: { findMany: none },
      entitlement: { findMany: none },
      funnelEvent: { findMany: none },
      product: { findMany: none },
      $queryRaw: none,
    };
    const recommendations = quiet(
      new RecommendationsService(prisma, { get: () => undefined } as any, redis, {} as any),
    );
    await expect(recommendations.getNextBestOffers('u', {})).resolves.toBeDefined();
    expect(prisma.product.findMany).toHaveBeenCalled();
  });

  it('the access store answers with an error its callers take as no answer', async () => {
    const store = new AccessStore(redis);
    expect(store.shared).toBe(true);
    await expect(store.get('k')).rejects.toThrow();
    await expect(store.incrementBy('k', 'f', 1, 60)).rejects.toThrow();
  });

  it('the readiness probe says down, and says it fast', async () => {
    const health = quiet(new HealthService({ $queryRaw: async () => [1] } as any, redis));
    const started = Date.now();
    const report = await health.check();
    expect(report.checks.redis.status).toBe('down');
    expect(report.status).toBe('degraded');
    expect(Date.now() - started).toBeLessThan(2500);
  });
});

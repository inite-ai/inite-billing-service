import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis from 'ioredis';

/**
 * Where the access-policy mode and the would-deny counters live: Redis, which
 * every instance shares. Without REDIS_URL (a single instance, or a test)
 * they live in this process.
 *
 * Nothing here may slow or fail a request: every command has a short timeout,
 * and the callers treat an error as "no answer".
 */
@Injectable()
export class AccessStore implements OnModuleDestroy {
  private readonly logger = new Logger(AccessStore.name);
  private redis: Redis | null = null;
  private resolved = false;
  private readonly values = new Map<string, string>();
  private readonly hashes = new Map<string, Map<string, number>>();

  constructor(private readonly config: ConfigService) {}

  private client(): Redis | null {
    if (this.resolved) return this.redis;
    this.resolved = true;
    const url = this.config.get<string>('REDIS_URL');
    if (!url) return (this.redis = null);
    this.redis = new Redis(url, {
      maxRetriesPerRequest: 1,
      lazyConnect: true,
      connectTimeout: 2000,
      commandTimeout: 2000,
    });
    this.redis.on('error', (err) => this.logger.debug(`access store redis error: ${err.message}`));
    return this.redis;
  }

  /** Whether the values are shared between instances. */
  get shared(): boolean {
    return this.client() !== null;
  }

  async get(key: string): Promise<string | null> {
    const redis = this.client();
    return redis ? redis.get(key) : (this.values.get(key) ?? null);
  }

  async set(key: string, value: string): Promise<void> {
    const redis = this.client();
    if (redis) await redis.set(key, value);
    else this.values.set(key, value);
  }

  /** Adds one to a field of a hash that expires `ttlSeconds` after its last write. */
  async increment(key: string, field: string, ttlSeconds: number): Promise<void> {
    const redis = this.client();
    if (redis) {
      await redis.multi().hincrby(key, field, 1).expire(key, ttlSeconds).exec();
      return;
    }
    const hash = this.hashes.get(key) ?? new Map<string, number>();
    hash.set(field, (hash.get(field) ?? 0) + 1);
    this.hashes.set(key, hash);
  }

  async size(key: string): Promise<number> {
    const redis = this.client();
    return redis ? redis.hlen(key) : (this.hashes.get(key)?.size ?? 0);
  }

  async readHash(key: string): Promise<Record<string, number>> {
    const redis = this.client();
    if (!redis) return Object.fromEntries(this.hashes.get(key) ?? []);
    const raw = await redis.hgetall(key);
    return Object.fromEntries(Object.entries(raw).map(([field, n]) => [field, Number(n) || 0]));
  }

  async onModuleDestroy(): Promise<void> {
    await this.redis?.quit().catch(() => undefined);
  }
}

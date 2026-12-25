import { Injectable } from '@nestjs/common';
import type Redis from 'ioredis';
import { RedisService } from '../common/redis/redis.service';

/**
 * Where the access-policy mode and the would-deny counters live: Redis, which
 * every instance shares. Without REDIS_URL (a single instance, or a test)
 * they live in this process.
 *
 * Nothing here may slow or fail a request: every command has a short timeout
 * (REDIS_CLIENT_OPTIONS), and the callers treat an error as "no answer".
 */
@Injectable()
export class AccessStore {
  private readonly values = new Map<string, string>();
  private readonly hashes = new Map<string, Map<string, number>>();
  /** When a hash kept in this process ends, for the ones written with `incrementBy`. */
  private readonly expiries = new Map<string, number>();

  constructor(private readonly redis: RedisService) {}

  private client(): Redis | null {
    return this.redis.client;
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

  /**
   * Adds `by` to a field of a hash that expires `ttlSeconds` after its last
   * write, and answers the field's new value: a counter a caller compares
   * with a limit. One round trip, and two instances adding at once each get
   * a different answer.
   */
  async incrementBy(key: string, field: string, by: number, ttlSeconds: number): Promise<number> {
    const redis = this.client();
    if (redis) {
      const replies = await redis.multi().hincrby(key, field, by).expire(key, ttlSeconds).exec();
      const [error, value] = replies?.[0] ?? [new Error('no reply'), null];
      if (error) throw error;
      const total = Number(value);
      if (!Number.isFinite(total)) throw new Error('no count');
      return total;
    }
    const now = Date.now();
    // Redis drops an expired key by itself; here the ended ones are swept
    // once there are many, so a long-lived process does not keep them all.
    if (this.expiries.size > 5000) {
      for (const [k, at] of this.expiries) if (at <= now) this.drop(k);
    }
    const hash = this.live(key, now) ?? new Map<string, number>();
    const total = (hash.get(field) ?? 0) + by;
    hash.set(field, total);
    this.hashes.set(key, hash);
    this.expiries.set(key, now + ttlSeconds * 1000);
    return total;
  }

  private drop(key: string): void {
    this.hashes.delete(key);
    this.expiries.delete(key);
  }

  /** The hash kept in this process, unless its time has passed. */
  private live(key: string, now = Date.now()): Map<string, number> | undefined {
    const at = this.expiries.get(key);
    if (at !== undefined && at <= now) this.drop(key);
    return this.hashes.get(key);
  }

  async size(key: string): Promise<number> {
    const redis = this.client();
    return redis ? redis.hlen(key) : (this.live(key)?.size ?? 0);
  }

  async readHash(key: string): Promise<Record<string, number>> {
    const redis = this.client();
    if (!redis) return Object.fromEntries(this.live(key) ?? []);
    const raw = await redis.hgetall(key);
    return Object.fromEntries(Object.entries(raw).map(([field, n]) => [field, Number(n) || 0]));
  }
}

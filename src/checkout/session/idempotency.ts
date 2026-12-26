import { Logger } from '@nestjs/common';
import type Redis from 'ioredis';
import { CheckoutSessionResponseDto } from '../../common/dto/checkout.dto';
import { RedisService } from '../../common/redis/redis.service';

/**
 * The idempotency keys of session creation: a key is claimed before the order
 * is created, holds the response once it is, and is released when creation
 * fails. Kept in Redis, or in this process when there is no Redis.
 */
export class CheckoutIdempotency {
  /** Fallback idempotency store when Redis is unavailable (single-instance
   * only — does not survive restart or span instances). */
  private readonly idempotencyStore: Map<string, CheckoutSessionResponseDto | string> = new Map();
  /** Written while the session is being created, replaced by the response. */
  private static readonly IDEM_IN_FLIGHT = '__in_flight__';
  /** How long a claim survives if the request dies without releasing it. */
  private static readonly IDEM_IN_FLIGHT_SECONDS = 60;
  private static readonly IDEM_TTL_SECONDS = 3600;

  constructor(
    private readonly redis: RedisService,
    private readonly logger: Logger,
  ) {}

  /**
   * Lazily-created Redis client for cross-instance / restart-surviving
   * idempotency. Null when REDIS_URL is unset — callers fall back to the
   * in-process Map. Errors are logged, never thrown (idempotency is best-effort).
   */
  private getRedis(): Redis | null {
    return this.redis.client;
  }

  /**
   * Claim an idempotency key, or report what already holds it.
   *
   * This used to be a plain read followed, much later, by a write. Two requests
   * carrying the same key — a double-clicked button, a client retry after a
   * timeout — both read nothing and both went on to create an order, which is
   * the one thing an idempotency key is for. The claim is now atomic: the first
   * request takes the key, the second is told the work is already happening.
   */
  async idempotencyClaim(
    key: string,
  ): Promise<
    | { kind: 'claimed' }
    | { kind: 'completed'; value: CheckoutSessionResponseDto }
    | { kind: 'in_flight' }
  > {
    const redis = this.getRedis();
    if (redis) {
      try {
        const claimed = await redis.set(
          key,
          CheckoutIdempotency.IDEM_IN_FLIGHT,
          'EX',
          CheckoutIdempotency.IDEM_IN_FLIGHT_SECONDS,
          'NX',
        );
        if (claimed) return { kind: 'claimed' };

        const raw = await redis.get(key);
        if (!raw) return { kind: 'claimed' }; // expired between the two calls
        if (raw === CheckoutIdempotency.IDEM_IN_FLIGHT) return { kind: 'in_flight' };
        return { kind: 'completed', value: JSON.parse(raw) as CheckoutSessionResponseDto };
      } catch (err: any) {
        this.logger.warn(`Redis idempotency claim failed, falling back: ${err.message}`);
      }
    }

    // Single-instance fallback. Node runs this to completion between awaits, so
    // the read and the write below cannot interleave within one process.
    const held = this.idempotencyStore.get(key);
    if (held === undefined) {
      this.idempotencyStore.set(key, CheckoutIdempotency.IDEM_IN_FLIGHT);
      return { kind: 'claimed' };
    }
    if (typeof held === 'string') return { kind: 'in_flight' };
    return { kind: 'completed', value: held };
  }

  /** Release a claim so a failed attempt can be retried immediately. */
  async idempotencyRelease(key: string): Promise<void> {
    const redis = this.getRedis();
    if (redis) {
      try {
        await redis.del(key);
        return;
      } catch (err: any) {
        this.logger.warn(`Redis idempotency release failed: ${err.message}`);
      }
    }
    this.idempotencyStore.delete(key);
  }

  async idempotencySet(key: string, value: CheckoutSessionResponseDto): Promise<void> {
    const redis = this.getRedis();
    if (redis) {
      try {
        await redis.set(key, JSON.stringify(value), 'EX', CheckoutIdempotency.IDEM_TTL_SECONDS);
        return;
      } catch (err: any) {
        this.logger.warn(`Redis idempotency write failed, falling back: ${err.message}`);
      }
    }
    this.idempotencyStore.set(key, value);
    // unref so the eviction timer never keeps the process (or a test run) alive.
    setTimeout(
      () => this.idempotencyStore.delete(key),
      CheckoutIdempotency.IDEM_TTL_SECONDS * 1000,
    ).unref();
  }
}

import { Injectable, Logger, OnApplicationShutdown } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Redis, { RedisOptions } from 'ioredis';

/**
 * The options of the one client. Each of the six clients this replaces set
 * the first two; the readiness probe and the access store also set the two
 * timeouts, and now every caller has them.
 *
 * - `lazyConnect`: nothing is opened until the first command, so a process
 *   that never asks Redis anything (most unit suites) opens no socket.
 * - `maxRetriesPerRequest: 1`: a command sent while Redis is away fails after
 *   one reconnection attempt instead of waiting in the offline queue for
 *   twenty. Every caller has an answer for that error (see `client`).
 * - `connectTimeout` / `commandTimeout`, 2 s: no caller waits on Redis longer
 *   than this. The commands are single keys and small hashes (SET NX, GET,
 *   DEL, HINCRBY, a one-key script, PING); one that has not answered in 2 s
 *   is treated as an outage.
 */
export const REDIS_CLIENT_OPTIONS: RedisOptions = {
  lazyConnect: true,
  maxRetriesPerRequest: 1,
  connectTimeout: 2000,
  commandTimeout: 2000,
};

/**
 * The application's one Redis client, BullMQ's own connections aside
 * (those are built by `BullModule` from `bullConnectionFromUrl`).
 *
 * Six services each opened a client of their own on the same `REDIS_URL`:
 * cron locks, checkout idempotency, the soft-cap notice of metering, the
 * recommendation cache, the access store and the readiness probe. Four of
 * them were never closed. It is provided by `RedisModule` and by nothing else
 * (test/single-redis-client.spec.ts fails otherwise).
 */
@Injectable()
export class RedisService implements OnApplicationShutdown {
  private readonly logger = new Logger(RedisService.name);
  private connection: Redis | null = null;
  private resolved = false;

  constructor(private readonly config: ConfigService) {}

  /**
   * The client, or `null` without `REDIS_URL` (a single instance, or a test).
   *
   * What a caller does with `null`, and with a command that fails, is the
   * caller's own and is not decided here: cron locks run unlocked without a
   * URL and skip the tick on an error; checkout idempotency and the access
   * store keep the value in the process; metering and recommendations go on
   * without it; the readiness probe reports `skipped` or `down`.
   */
  get client(): Redis | null {
    if (this.resolved) return this.connection;
    this.resolved = true;
    const url = this.config.get<string>('REDIS_URL');
    if (!url) return (this.connection = null);
    this.connection = new Redis(url, REDIS_CLIENT_OPTIONS);
    // Without a listener ioredis prints every reconnection error itself.
    this.connection.on('error', (err) => this.logger.warn(`redis error: ${err.message}`));
    return this.connection;
  }

  /**
   * The last hook of a shutdown, as for the database client: requests in
   * flight and queue jobs still use the client while `onModuleDestroy` runs.
   */
  async onApplicationShutdown(): Promise<void> {
    const connection = this.connection;
    if (!connection) return;
    // A client that never sent a command has no socket; QUIT would open one.
    if (connection.status === 'wait') {
      connection.disconnect();
      return;
    }
    const ended = new Promise<void>((resolve) => connection.once('end', resolve));
    await connection.quit().catch(() => connection.disconnect());
    // QUIT is answered before the socket is closed; the hook returns when it is.
    if (connection.status !== 'end') {
      await Promise.race([ended, new Promise((resolve) => setTimeout(resolve, 1000).unref())]);
    }
  }
}

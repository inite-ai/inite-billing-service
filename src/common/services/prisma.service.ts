import { Injectable, OnApplicationShutdown, OnModuleInit } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { pooledDatabaseUrl } from '../database/pool';
import { providerConfigSeal } from './provider-config-seal';

/**
 * The database client. One instance per application, provided by
 * `DatabaseModule` only: every instance is a connection pool of its own
 * (src/common/database/pool.ts).
 */
@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnApplicationShutdown {
  constructor() {
    const url = process.env.DATABASE_URL;
    // Without a URL the client is built as before and fails on its first
    // query, which is what the suites that never reach a database rely on.
    super(url ? { datasources: { db: { url: pooledDatabaseUrl(url) } } } : undefined);
    // Rail credentials are sealed at rest and opened on read, for every caller.
    this.$use(providerConfigSeal);
  }

  async onModuleInit() {
    await this.$connect();
  }

  /**
   * The last hook of a shutdown, not `onModuleDestroy`: that one runs before
   * the HTTP server has answered its requests in flight and before the queue
   * workers have finished their jobs, and a query made after `$disconnect`
   * opens the pool again with nothing left to close it.
   */
  async onApplicationShutdown() {
    await this.$disconnect();
  }
}

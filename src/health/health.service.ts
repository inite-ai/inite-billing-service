import { Injectable, Logger } from '@nestjs/common';
import { RedisService } from '../common/redis/redis.service';
import { PrismaService } from '../common/services/prisma.service';

export interface DependencyCheck {
  status: 'ok' | 'down' | 'skipped';
  error?: string;
}

export interface ReadinessReport {
  status: 'ok' | 'degraded';
  timestamp: string;
  checks: {
    database: DependencyCheck;
    redis: DependencyCheck;
  };
}

/**
 * Readiness probing for the dependencies the service cannot work without.
 *
 * `/health` answers whether the process is up, which is all a liveness probe
 * needs — but it answers 200 just as happily when Postgres is unreachable and
 * every request is failing. Anything gating a deploy has to ask a question the
 * dependencies can actually fail.
 */
@Injectable()
export class HealthService {
  private readonly logger = new Logger(HealthService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
  ) {}

  async check(): Promise<ReadinessReport> {
    const [database, redis] = await Promise.all([this.checkDatabase(), this.checkRedis()]);

    return {
      status: database.status === 'down' || redis.status === 'down' ? 'degraded' : 'ok',
      timestamp: new Date().toISOString(),
      checks: { database, redis },
    };
  }

  private async checkDatabase(): Promise<DependencyCheck> {
    try {
      await this.prisma.$queryRaw`SELECT 1`;
      return { status: 'ok' };
    } catch (error: any) {
      this.logger.warn(`readiness: database down — ${error.message}`);
      return { status: 'down', error: error.message };
    }
  }

  private async checkRedis(): Promise<DependencyCheck> {
    // The application's client: its 2 s connect and command timeouts are what
    // keep a probe from hanging the endpoint it is reporting on.
    const client = this.redis.client;
    // No REDIS_URL is a deliberate single-instance/dev configuration, not a
    // failure — queues and cron locks degrade in a documented way.
    if (!client) return { status: 'skipped' };

    try {
      const pong = await client.ping();
      return pong === 'PONG' ? { status: 'ok' } : { status: 'down', error: `PING → ${pong}` };
    } catch (error: any) {
      this.logger.warn(`readiness: redis down — ${error.message}`);
      return { status: 'down', error: error.message };
    }
  }
}

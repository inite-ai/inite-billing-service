import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { HealthModule } from '../health/health.module';
import { MetricsController } from './metrics.controller';
import { MetricsService } from './metrics.service';

/**
 * `GET /metrics`. The metrics themselves are in metrics.ts and need no module:
 * this one only answers the scrape.
 */
@Module({
  imports: [AuthModule, HealthModule],
  controllers: [MetricsController],
  providers: [MetricsService],
})
export class MetricsModule {}

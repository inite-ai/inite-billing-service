import { Controller, Get, Header, UseGuards } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { JwtOrServiceGuard } from '../auth/guards/jwt-or-service.guard';
import { ServiceOrOperatorGuard } from '../auth/guards/service-or-operator.guard';
import { Access, Machine, Operator } from '../common/access-policy';
import { MetricsService } from './metrics.service';
import { CONTENT_TYPE } from './registry';

/**
 * The Prometheus scrape. The same door as `GET /health/backlog`, for the same
 * reason: the numbers describe business volume, so a monitor presents a
 * service key and a person has to be an operator.
 */
@ApiExcludeController()
@Controller('metrics')
export class MetricsController {
  constructor(private readonly metricsService: MetricsService) {}

  @Get()
  @UseGuards(JwtOrServiceGuard, ServiceOrOperatorGuard)
  @Header('Content-Type', CONTENT_TYPE)
  @Header('Cache-Control', 'no-store')
  @Access(Machine({ credential: 'key' }), Operator())
  scrape(): Promise<string> {
    return this.metricsService.expose();
  }
}

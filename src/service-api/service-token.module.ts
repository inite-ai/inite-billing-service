import { Module } from '@nestjs/common';
import { ServiceTokenGuard } from './service-token.guard';

/**
 * `ServiceTokenGuard`, provided once. A module of its own because
 * `CreditsModule` needs the guard and cannot import `ServiceApiModule`:
 * that one imports checkout, which reaches credits through the payment
 * orchestrator.
 */
@Module({
  providers: [ServiceTokenGuard],
  exports: [ServiceTokenGuard],
})
export class ServiceTokenModule {}

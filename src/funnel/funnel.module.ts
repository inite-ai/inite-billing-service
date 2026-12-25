import { Module } from '@nestjs/common';
import { FunnelService } from './funnel.service';

@Module({
  providers: [FunnelService],
  exports: [FunnelService],
})
export class FunnelModule {}

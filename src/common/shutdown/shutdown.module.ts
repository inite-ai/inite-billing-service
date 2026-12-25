import { Global, Module } from '@nestjs/common';
import { DiscoveryModule } from '@nestjs/core';
import { ShutdownDrainService } from './shutdown-drain.service';

/** What a stop of the process uses: see graceful-shutdown.ts. */
@Global()
@Module({
  imports: [DiscoveryModule],
  providers: [ShutdownDrainService],
  exports: [ShutdownDrainService],
})
export class ShutdownModule {}

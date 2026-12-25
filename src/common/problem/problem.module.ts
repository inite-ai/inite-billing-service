import { Module } from '@nestjs/common';
import { AccessModule } from '../../access/access.module';
import { AuthModule } from '../../auth/auth.module';
import { ProblemAdminController } from './problem-admin.controller';
import { ProblemSettingsService } from './problem-settings.service';

/**
 * The runtime setting of the problem filter (PROBLEM_LEGACY_MEMBERS) and the
 * operator's page for it. The filter itself is bound in AppModule.
 */
@Module({
  imports: [AuthModule, AccessModule],
  controllers: [ProblemAdminController],
  providers: [ProblemSettingsService],
  exports: [ProblemSettingsService],
})
export class ProblemModule {}

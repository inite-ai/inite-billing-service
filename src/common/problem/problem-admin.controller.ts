import { Body, Controller, Get, Put, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsIn } from 'class-validator';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../../auth/guards/roles.guard';
import { Roles } from '../../auth/decorators/roles.decorator';
import { AccessStore } from '../../access/access-store';
import { Access, Operator } from '../access-policy';
import {
  DEFAULT_PROBLEM_LEGACY_MEMBERS,
  LEGACY_MEMBERS,
  PROBLEM_LEGACY_MEMBERS_MODES,
  ProblemSettingsService,
  type ProblemLegacyMembers,
} from './problem-settings.service';

class UpdateProblemSettingsDto {
  @IsIn(PROBLEM_LEGACY_MEMBERS_MODES as unknown as string[])
  legacyMembers!: ProblemLegacyMembers;
}

@ApiTags('Admin')
@Controller('v1/admin/problems')
@UseGuards(JwtAuthGuard, RolesGuard)
@Access(Operator())
@Roles('admin')
export class ProblemAdminController {
  constructor(
    private readonly settings: ProblemSettingsService,
    private readonly store: AccessStore,
  ) {}

  private async view() {
    const settings = await this.settings.current();
    return {
      legacyMembers: settings.legacyMembers,
      updatedAt: settings.updatedAt,
      defaultLegacyMembers: DEFAULT_PROBLEM_LEGACY_MEMBERS,
      modes: PROBLEM_LEGACY_MEMBERS_MODES,
      members: LEGACY_MEMBERS,
      // false: no REDIS_URL, so the setting lives in one process.
      shared: this.store.shared,
    };
  }

  @Get('settings')
  @ApiOperation({
    summary: 'PROBLEM_LEGACY_MEMBERS: whether errors carry statusCode, message, error',
  })
  getSettings() {
    return this.view();
  }

  @Put('settings')
  @ApiOperation({ summary: 'Set PROBLEM_LEGACY_MEMBERS (on, off)' })
  async updateSettings(@Body() body: UpdateProblemSettingsDto) {
    await this.settings.update(body);
    return this.view();
  }
}

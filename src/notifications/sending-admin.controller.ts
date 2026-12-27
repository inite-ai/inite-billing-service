import { Body, Controller, Get, Put, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsBoolean, IsOptional } from 'class-validator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { AccessStore } from '../access/access-store';
import { Access, Operator } from '../common/access-policy';
import { DEFAULT_SENDING, SendingSettingsService } from './sending-settings.service';

/** Each switch is optional: the one left out stays as it is. */
class UpdateSendingSettingsDto {
  @IsOptional()
  @IsBoolean()
  emailEnabled?: boolean;

  @IsOptional()
  @IsBoolean()
  outreachEnabled?: boolean;
}

@ApiTags('Admin')
@Controller('v1/admin/notifications')
@UseGuards(JwtAuthGuard, RolesGuard)
@Access(Operator())
@Roles('admin')
export class SendingAdminController {
  constructor(
    private readonly settings: SendingSettingsService,
    private readonly store: AccessStore,
  ) {}

  private async view() {
    const settings = await this.settings.current();
    return {
      emailEnabled: settings.emailEnabled,
      outreachEnabled: settings.outreachEnabled,
      updatedAt: settings.updatedAt,
      defaults: DEFAULT_SENDING,
      // false: no REDIS_URL, so the settings live in one process.
      shared: this.store.shared,
    };
  }

  @Get('settings')
  @ApiOperation({
    summary: 'NOTIFICATIONS_EMAIL_ENABLED and OUTREACH_ENABLED: whether email and outreach go out',
  })
  getSettings() {
    return this.view();
  }

  @Put('settings')
  @ApiOperation({ summary: 'Set NOTIFICATIONS_EMAIL_ENABLED and OUTREACH_ENABLED' })
  async updateSettings(@Body() body: UpdateSendingSettingsDto) {
    await this.settings.update(body);
    return this.view();
  }
}

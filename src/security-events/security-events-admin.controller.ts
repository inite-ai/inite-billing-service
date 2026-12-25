import { Body, Controller, Get, Put, Query, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsISO8601,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { Roles } from '../auth/decorators/roles.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Access, Operator } from '../common/access-policy';
import { SECURITY_EVENT_NAMES, SECURITY_EVENT_OUTCOMES, metaOf } from './catalogue';
import {
  DEFAULT_RETENTION_DAYS,
  DEFAULT_VOLUME_RETENTION_DAYS,
  MAX_RETENTION_DAYS,
  SecurityEventsSettingsService,
} from './security-events-settings.service';
import { MAX_PAGE_SIZE, SecurityEventsStore } from './security-events.store';

export class SecurityEventsQueryDto {
  @IsOptional()
  @IsIn(SECURITY_EVENT_NAMES)
  event?: string;

  @IsOptional()
  @IsIn(SECURITY_EVENT_OUTCOMES as string[])
  outcome?: string;

  @IsOptional()
  @Matches(/^[a-z0-9_.:-]{1,48}$/)
  reason?: string;

  /** A user id: the actor, an agent, or the person an agent acted for. */
  @IsOptional()
  @IsString()
  @MaxLength(255)
  actor?: string;

  /** A client id or product code. */
  @IsOptional()
  @IsString()
  @MaxLength(255)
  client?: string;

  /** `METHOD /pattern`, or its beginning. */
  @IsOptional()
  @IsString()
  @MaxLength(200)
  route?: string;

  @IsOptional()
  @IsISO8601()
  since?: string;

  @IsOptional()
  @IsISO8601()
  until?: string;

  /** The `nextCursor` of the page before. */
  @IsOptional()
  @Matches(/^\d{1,18}$/)
  cursor?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(MAX_PAGE_SIZE)
  limit?: number;
}

export class UpdateSecurityEventsSettingsDto {
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(MAX_RETENTION_DAYS)
  retentionDays?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(MAX_RETENTION_DAYS)
  volumeRetentionDays?: number;
}

/** The operator's read of the security event table, and its retention. */
@ApiTags('Admin')
@Controller('v1/admin/security-events')
@UseGuards(JwtAuthGuard, RolesGuard)
@Access(Operator())
@Roles('admin')
export class SecurityEventsAdminController {
  constructor(
    private readonly store: SecurityEventsStore,
    private readonly settings: SecurityEventsSettingsService,
  ) {}

  @Get()
  @ApiOperation({
    summary:
      'Security events, newest first: filter by event, outcome, reason, actor, client, route and time',
  })
  async list(@Query() query: SecurityEventsQueryDto) {
    const page = await this.store.list({
      ...query,
      since: query.since ? new Date(query.since) : undefined,
      until: query.until ? new Date(query.until) : undefined,
    });
    return { ...page, events: SECURITY_EVENT_NAMES.map((name) => ({ name, ...metaOf(name) })) };
  }

  private async view() {
    return {
      ...(await this.settings.current()),
      defaults: {
        retentionDays: DEFAULT_RETENTION_DAYS,
        volumeRetentionDays: DEFAULT_VOLUME_RETENTION_DAYS,
      },
      maxDays: MAX_RETENTION_DAYS,
    };
  }

  @Get('settings')
  @ApiOperation({ summary: 'How long change-class and volume-class security events are kept' })
  getSettings() {
    return this.view();
  }

  @Put('settings')
  @ApiOperation({ summary: 'Set the retention of security events, in days' })
  async updateSettings(@Body() body: UpdateSecurityEventsSettingsDto) {
    await this.settings.update(body);
    return this.view();
  }
}

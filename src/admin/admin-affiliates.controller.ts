import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Body,
  Param,
  Query,
  UseGuards,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { ApiTags, ApiOperation } from '@nestjs/swagger';
import { CreateReferralLevelDto, UpdateReferralLevelDto } from './dto/referral-level.dto';
import { CreatePayoutProviderDto, UpdatePayoutProviderDto } from './dto/provider.dto';
import {
  ApplyReferralTemplateDto,
  BulkPayoutDto,
  FailPayoutDto,
  UpdateAffiliateDto,
} from './dto/affiliate-admin.dto';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { AdminAffiliatesService } from './services/admin-affiliates.service';
import { AdminProvidersService } from './services/admin-providers.service';
import { ReferralLevelsService } from '../affiliates/referral-levels.service';
import { Access, Operator } from '../common/access-policy';
import { AdminActionSubject, plainValue } from '../security-events/admin-action.interceptor';

/** The affiliate programme: affiliates, referral levels, payouts and the providers that send them. */
@ApiTags('Admin')
@Controller('v1/admin')
@UseGuards(JwtAuthGuard, RolesGuard)
@Access(Operator())
@Roles('admin')
export class AdminAffiliatesController {
  constructor(
    private readonly affiliatesService: AdminAffiliatesService,
    private readonly providersService: AdminProvidersService,
    private readonly referralLevelsService: ReferralLevelsService,
  ) {}

  // ─── Affiliates ────────────────────────────────────────────

  @Get('affiliates')
  @ApiOperation({ summary: 'List all affiliates' })
  async getAffiliates(
    @Query('status') status?: string,
    @Query('serviceId') serviceId?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('sortBy') sortBy?: string,
    @Query('sortOrder') sortOrder?: string,
  ) {
    return this.affiliatesService.getAffiliates({
      status,
      serviceId,
      page: page ? parseInt(page, 10) : undefined,
      limit: limit ? parseInt(limit, 10) : undefined,
      sortBy,
      sortOrder,
    });
  }

  @Put('affiliates/:id')
  @ApiOperation({ summary: 'Update an affiliate' })
  async updateAffiliate(@Param('id') id: string, @Body() body: UpdateAffiliateDto) {
    return this.affiliatesService.updateAffiliate(id, body);
  }

  // ─── Referral Levels ───────────────────────────────────────

  @Get('referral-levels')
  @ApiOperation({ summary: 'List all referral levels' })
  async getReferralLevels(@Query('serviceId') serviceId?: string) {
    return this.referralLevelsService.getAllLevels(serviceId);
  }

  @Post('referral-levels')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Create a referral level' })
  async createReferralLevel(@Body() body: CreateReferralLevelDto) {
    return this.referralLevelsService.createLevel(body);
  }

  @Put('referral-levels/:id')
  @ApiOperation({ summary: 'Update a referral level' })
  async updateReferralLevel(@Param('id') id: string, @Body() body: UpdateReferralLevelDto) {
    return this.referralLevelsService.updateLevel(id, body);
  }

  @Delete('referral-levels/:id')
  @ApiOperation({ summary: 'Delete a referral level' })
  async deleteReferralLevel(@Param('id') id: string) {
    return this.referralLevelsService.deleteLevel(id);
  }

  @Get('referral-templates')
  @ApiOperation({ summary: 'List available referral level templates' })
  async getReferralTemplates() {
    return this.referralLevelsService.getTemplates();
  }

  @Post('referral-templates/apply')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Apply a referral template to a service' })
  async applyReferralTemplate(@Body() body: ApplyReferralTemplateDto) {
    return this.referralLevelsService.applyTemplate(body.serviceId, body.templateKey);
  }

  // ─── Payouts ───────────────────────────────────────────────

  @Get('payouts')
  @ApiOperation({ summary: 'List all payouts' })
  async getPayouts(
    @Query('status') status?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('sortBy') sortBy?: string,
    @Query('sortOrder') sortOrder?: string,
  ) {
    return this.affiliatesService.getPayouts({
      status,
      page: page ? parseInt(page, 10) : undefined,
      limit: limit ? parseInt(limit, 10) : undefined,
      sortBy,
      sortOrder,
    });
  }

  @Post('payouts/bulk')
  // No `:id`: the row of the action says which payouts and what was asked.
  @AdminActionSubject(({ body }) => {
    const ids: unknown[] = Array.isArray(body?.ids) ? body.ids : [];
    return {
      targetType: 'payouts',
      details: {
        action: plainValue(body?.action),
        count: ids.length,
        ids: ids.filter((id): id is string => typeof id === 'string'),
      },
    };
  })
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Process or fail a selection of payouts, reporting each outcome' })
  async bulkPayouts(@Body() body: BulkPayoutDto) {
    return this.affiliatesService.bulkPayoutAction(body);
  }

  @Post('payouts/:id/process')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Process a payout' })
  async processPayout(@Param('id') id: string) {
    return this.affiliatesService.processPayout(id);
  }

  @Post('payouts/:id/fail')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Mark payout as failed' })
  async failPayout(@Param('id') id: string, @Body() body: FailPayoutDto) {
    return this.affiliatesService.failPayout(id, body?.reason);
  }

  // ─── Payout Providers ──────────────────────────────────────

  @Get('payout-providers')
  @ApiOperation({ summary: 'List all payout providers' })
  async getPayoutProviders() {
    return this.providersService.getPayoutProviders();
  }

  @Post('payout-providers')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Create a payout provider' })
  async createPayoutProvider(@Body() body: CreatePayoutProviderDto) {
    return this.providersService.createPayoutProvider(body);
  }

  @Put('payout-providers/:id')
  @ApiOperation({ summary: 'Update a payout provider' })
  async updatePayoutProvider(@Param('id') id: string, @Body() body: UpdatePayoutProviderDto) {
    return this.providersService.updatePayoutProvider(id, body);
  }

  @Delete('payout-providers/:id')
  @ApiOperation({ summary: 'Delete a payout provider' })
  async deletePayoutProvider(@Param('id') id: string) {
    return this.providersService.deletePayoutProvider(id);
  }
}

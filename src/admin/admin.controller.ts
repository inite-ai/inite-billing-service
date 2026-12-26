import {
  BadRequestException,
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Body,
  Param,
  Query,
  Res,
  UseGuards,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { Response } from 'express';
import { ApiTags, ApiOperation } from '@nestjs/swagger';
import { CreatePromoCodeDto, UpdatePromoCodeDto } from './dto/create-promo-code.dto';
import { CreatePaymentProviderDto, UpdatePaymentProviderDto } from './dto/provider.dto';
import { AdminAdjustCreditsDto } from './dto/credits-admin.dto';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { AdminProvidersService } from './services/admin-providers.service';
import { AdminStatsService } from './services/admin-stats.service';
import { AdminCreditsService } from './services/admin-credits.service';
import {
  AdminExportService,
  EXPORT_RESOURCES,
  ExportResource,
} from './services/admin-export.service';
import { PromoCodesService } from '../promo-codes/promo-codes.service';
import { FunnelService } from '../funnel/funnel.service';
import { CreditsService } from '../credits/credits.service';
import { Access, Operator } from '../common/access-policy';
import { AdminActionSubject, plainValue } from '../security-events/admin-action.interceptor';

/** Payment providers, webhooks, promo codes, the funnel, credits, exports and the totals. */
@ApiTags('Admin')
@Controller('v1/admin')
@UseGuards(JwtAuthGuard, RolesGuard)
@Access(Operator())
@Roles('admin')
export class AdminController {
  constructor(
    private readonly providersService: AdminProvidersService,
    private readonly statsService: AdminStatsService,
    private readonly exportService: AdminExportService,
    private readonly promoCodesService: PromoCodesService,
    private readonly funnelService: FunnelService,
    private readonly creditsService: CreditsService,
    private readonly adminCredits: AdminCreditsService,
  ) {}

  // ─── Payment Providers ──────────────────────────────────────

  @Get('payment-providers')
  @ApiOperation({ summary: 'List all payment providers' })
  async getPaymentProviders() {
    return this.providersService.getPaymentProviders();
  }

  @Post('payment-providers')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Create a payment provider' })
  async createPaymentProvider(@Body() body: CreatePaymentProviderDto) {
    return this.providersService.createPaymentProvider(body);
  }

  @Put('payment-providers/:id')
  @ApiOperation({ summary: 'Update a payment provider' })
  async updatePaymentProvider(@Param('id') id: string, @Body() body: UpdatePaymentProviderDto) {
    return this.providersService.updatePaymentProvider(id, body);
  }

  @Delete('payment-providers/:id')
  @ApiOperation({ summary: 'Delete a payment provider' })
  async deletePaymentProvider(@Param('id') id: string) {
    return this.providersService.deletePaymentProvider(id);
  }

  // ─── Webhooks ──────────────────────────────────────────────

  @Get('webhooks')
  @ApiOperation({ summary: 'List webhook events' })
  async getWebhooks(
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('status') status?: string,
    @Query('sortBy') sortBy?: string,
    @Query('sortOrder') sortOrder?: string,
  ) {
    return this.statsService.getWebhooks({
      page: page ? parseInt(page, 10) : undefined,
      limit: limit ? parseInt(limit, 10) : undefined,
      status,
      sortBy,
      sortOrder,
    });
  }

  // ─── Promo Codes ──────────────────────────────────────────

  @Get('promo-codes')
  @ApiOperation({ summary: 'List all promo codes' })
  async getPromoCodes(
    @Query('serviceId') serviceId?: string,
    @Query('isActive') isActive?: string,
  ) {
    return this.promoCodesService.findAll({
      serviceId,
      isActive: isActive !== undefined ? isActive === 'true' : undefined,
    });
  }

  @Post('promo-codes')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Create a promo code' })
  async createPromoCode(@Body() body: CreatePromoCodeDto) {
    return this.promoCodesService.create(body);
  }

  @Put('promo-codes/:id')
  @ApiOperation({ summary: 'Update a promo code' })
  async updatePromoCode(@Param('id') id: string, @Body() body: UpdatePromoCodeDto) {
    return this.promoCodesService.update(id, body);
  }

  @Delete('promo-codes/:id')
  @ApiOperation({ summary: 'Delete a promo code' })
  async deletePromoCode(@Param('id') id: string) {
    return this.promoCodesService.delete(id);
  }

  @Get('promo-codes/:id/usage')
  @ApiOperation({ summary: 'Get promo code usage stats' })
  async getPromoCodeUsage(@Param('id') id: string) {
    return this.promoCodesService.getUsageStats(id);
  }

  // ─── Funnel / CJM ────────────────────────────────────────────

  @Get('funnel/pipeline')
  @ApiOperation({ summary: 'Get funnel pipeline data for kanban view' })
  async getFunnelPipeline(@Query('serviceId') serviceId?: string) {
    return this.funnelService.getPipelineData(serviceId);
  }

  @Get('funnel/metrics')
  @ApiOperation({ summary: 'Get funnel metrics' })
  async getFunnelMetrics(
    @Query('serviceId') serviceId?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
  ) {
    return this.funnelService.getFunnelMetrics({
      serviceId,
      from: from ? new Date(from) : undefined,
      to: to ? new Date(to) : undefined,
    });
  }

  @Get('funnel/timeseries')
  @ApiOperation({ summary: 'Get funnel time series breakdown' })
  async getFunnelTimeSeries(
    @Query('serviceId') serviceId?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('granularity') granularity?: string,
  ) {
    return this.funnelService.getFunnelTimeSeries({
      serviceId,
      from: from ? new Date(from) : new Date(Date.now() - 30 * 24 * 60 * 60 * 1000),
      to: to ? new Date(to) : new Date(),
      granularity: (granularity as 'day' | 'week' | 'month') || 'day',
    });
  }

  @Get('funnel/user/:userId')
  @ApiOperation({ summary: 'Get user journey timeline' })
  async getUserJourney(@Param('userId') userId: string) {
    return this.funnelService.getUserJourney(userId);
  }

  @Get('funnel/abandoned')
  @ApiOperation({ summary: 'Get abandoned checkouts' })
  async getAbandonedCheckouts(@Query('page') page?: string, @Query('limit') limit?: string) {
    return this.funnelService.getAbandonedCheckouts({
      page: page ? parseInt(page, 10) : undefined,
      limit: limit ? parseInt(limit, 10) : undefined,
    });
  }

  // ─── Credits ────────────────────────────────────────────────

  @Get('credits')
  @ApiOperation({ summary: 'List all credit balances with filters' })
  async getCreditBalances(
    @Query('userId') userId?: string,
    @Query('serviceId') serviceId?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('sortBy') sortBy?: string,
    @Query('sortOrder') sortOrder?: string,
  ) {
    return this.creditsService.listBalances({
      userId,
      serviceId,
      page: page ? parseInt(page, 10) : undefined,
      limit: limit ? parseInt(limit, 10) : undefined,
      sortBy,
      sortOrder,
    });
  }

  @Post('credits/adjust')
  // No `:id`: the row of the action says whose credits, how many, and where.
  @AdminActionSubject(({ body }) => ({
    targetType: 'user',
    targetId: typeof body?.userId === 'string' ? body.userId : null,
    details: { amount: plainValue(body?.amount), serviceId: plainValue(body?.serviceId) },
  }))
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Manual credit adjustment' })
  async adjustCredits(@Body() body: AdminAdjustCreditsDto) {
    // The ledger row should always carry a justification; the operator's own
    // wording when they gave one.
    return this.adminCredits.adjust({
      ...body,
      description: body.description || 'admin adjustment',
    });
  }

  @Get('credits/:userId/usage')
  @ApiOperation({ summary: 'Get user credit usage history' })
  async getUserCreditUsage(
    @Param('userId') userId: string,
    @Query('serviceId') serviceId?: string,
    @Query('type') type?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.creditsService.getUsageHistory(userId, {
      serviceId,
      type,
      page: page ? parseInt(page, 10) : undefined,
      limit: limit ? parseInt(limit, 10) : undefined,
    });
  }

  // ─── Export ────────────────────────────────────────────────

  /**
   * One route for every exportable list. The filters and sort are the list's
   * own, so the file matches the screen the operator pressed the button on;
   * anything larger than the row cap is refused with a message rather than
   * quietly truncated into a file that looks complete.
   */
  @Get('export/:resource')
  @ApiOperation({
    summary: 'Export a list as CSV (orders, subscriptions, payouts, affiliates, customers)',
  })
  async exportCsv(
    @Param('resource') resource: string,
    @Res() res: Response,
    @Query('status') status?: string,
    @Query('userId') userId?: string,
    @Query('serviceId') serviceId?: string,
    @Query('search') search?: string,
    @Query('sortBy') sortBy?: string,
    @Query('sortOrder') sortOrder?: string,
  ) {
    if (!EXPORT_RESOURCES.includes(resource as ExportResource)) {
      throw new BadRequestException(
        `Unknown export resource "${resource}". Expected one of: ${EXPORT_RESOURCES.join(', ')}`,
      );
    }

    const { filename, csv, rows } = await this.exportService.toCsvFile(resource as ExportResource, {
      status,
      userId,
      serviceId,
      search,
      sortBy,
      sortOrder,
    });

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    // Read by the UI to tell the operator how many rows they just downloaded.
    res.setHeader('X-Export-Rows', String(rows));
    res.setHeader('Access-Control-Expose-Headers', 'Content-Disposition, X-Export-Rows');
    res.send(csv);
  }

  // ─── Stats ─────────────────────────────────────────────────

  @Get('stats')
  @ApiOperation({ summary: 'Get overall statistics' })
  async getStats() {
    return this.statsService.getStats();
  }

  @Get('stats/triage')
  @ApiOperation({ summary: 'Counts of everything currently waiting for an operator' })
  async getTriage() {
    return this.statsService.getTriage();
  }
}

import {
  BadRequestException,
  ConflictException,
  Controller,
  Get,
  Post,
  Body,
  Param,
  Query,
  UseGuards,
  HttpCode,
  HttpStatus,
  ForbiddenException,
} from '@nestjs/common';
import { ApiTags, ApiOperation } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { JwtOrServiceGuard } from '../auth/guards/jwt-or-service.guard';
import { ServiceAuthGuard } from '../auth/guards/service-auth.guard';
import { User, RequestUser } from '../auth/decorators/user.decorator';
import { CreditsService } from './credits.service';
import { publicApiValidation } from '../common/pipes/public-api-validation.pipe';
import { AdjustCreditsDto, ConsumeCreditsDto } from './dto/credits.dto';
import { MeteringService } from './metering.service';
import { Access, Machine, Session } from '../common/access-policy';

export const CONSUME_KEY_PREFIX = 'consume:';

/**
 * The key a charge made over POST /v1/credits/consume is stored under.
 *
 * The ledger keeps one row per customer and key, whoever wrote it: a hold
 * (`hold:<service>:`), a grant (`grant:`), the MCP tool (`tool:`), the MCP
 * gateway (`mcp:`, `prepared:`). A caller's own key is put behind who the
 * caller is and the balance the call is for, so that it names one charge on
 * one balance: a service's key cannot meet another service's, a person's
 * token cannot meet a service's, and neither can meet a key of the other
 * kinds, whatever the caller sends. The caller and the balance come from the
 * verified credential and the scope the controller derived, never from the
 * key itself.
 */
export function consumeKey(
  caller: { isService?: boolean },
  serviceId: string | undefined,
  key: string,
): string {
  return `${CONSUME_KEY_PREFIX}${caller.isService ? 'svc' : 'usr'}:${serviceId ?? 'platform'}:${key}`;
}

@ApiTags('Credits')
@Controller('v1/credits')
export class CreditsController {
  constructor(
    private readonly creditsService: CreditsService,
    private readonly meteringService: MeteringService,
  ) {}

  // ─── User endpoints (JWT auth) ────────────────────────────

  @Get('me')
  @UseGuards(JwtAuthGuard)
  @ApiOperation({ summary: 'Get all my credit balances' })
  @Access(Session({ demo: 'read' }), { enforced: false })
  async getMyBalances(@User() user: RequestUser) {
    return this.creditsService.getUserBalances(user.userId);
  }

  @Get('me/usage')
  @UseGuards(JwtAuthGuard)
  @ApiOperation({ summary: 'Get my usage history' })
  @Access(Session({ demo: 'read' }), { enforced: false })
  async getMyUsageHistory(
    @User() user: RequestUser,
    @Query('serviceId') serviceId?: string,
    @Query('type') type?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.creditsService.getUsageHistory(user.userId, {
      serviceId,
      type,
      page: page ? parseInt(page, 10) : undefined,
      limit: limit ? Math.min(parseInt(limit, 10), 100) : undefined,
    });
  }

  @Get('me/usage/breakdown')
  @UseGuards(JwtAuthGuard)
  @ApiOperation({ summary: 'Get my usage breakdown by feature/day' })
  @Access(Session({ demo: 'read' }), { enforced: false })
  async getMyUsageBreakdown(
    @User() user: RequestUser,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('groupBy') groupBy?: string,
    @Query('featureCode') featureCode?: string,
  ) {
    return this.meteringService.getUsageBreakdown({
      userId: user.userId,
      from: from ? new Date(from) : undefined,
      to: to ? new Date(to) : undefined,
      groupBy: groupBy === 'day' ? 'day' : 'feature',
      featureCode,
    });
  }

  // ─── Service endpoints (JWT or Service API key) ───────────

  @Get('features')
  @UseGuards(JwtOrServiceGuard)
  @ApiOperation({ summary: 'List active metered features (codes and rates)' })
  @Access(Session({ demo: 'read' }), Machine({ credential: 'key' }), { enforced: false })
  async listFeatures() {
    return this.meteringService.listFeatures();
  }

  @Post('consume')
  @UseGuards(ServiceAuthGuard)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Consume credits for a user (flat or metered)' })
  @Access(Machine({ credential: 'key' }))
  async consumeCredits(
    @User() user: RequestUser,
    @Body(publicApiValidation()) body: ConsumeCreditsDto,
  ) {
    // A product charges its customer: the caller is a service key, never the
    // person whose credits are spent. The guard refuses a session token; this
    // is the same rule where the charge is made.
    if (!user.isService) {
      throw new ForbiddenException('Only service accounts can consume credits');
    }
    const userId = body.userId;
    if (!userId) {
      throw new BadRequestException('userId is required');
    }
    // A service key may only ever act within its OWN service scope. Deriving the
    // scope from the authenticated key (never body.serviceId) stops one service
    // from draining credits booked under another service's scope.
    const serviceId = user.serviceId;
    // `earlier` is the ledger's own record of a repeated key, for callers
    // inside billing. The HTTP answer stays what it was.
    const { earlier: _earlier, ...result } = await this.creditsService.consume({
      ...body,
      userId,
      serviceId,
      // Without a key the call is charged every time, as before.
      idempotencyKey: body.idempotencyKey
        ? consumeKey(user, serviceId, body.idempotencyKey)
        : undefined,
    });
    // A key that already paid for something else is not a charge that failed
    // for want of credits: it is refused as its own problem.
    if (result.conflict) {
      throw new ConflictException({
        statusCode: HttpStatus.CONFLICT,
        code: 'idempotency_key_reused',
        message: result.error,
      });
    }
    return result;
  }

  @Post('adjust')
  @UseGuards(ServiceAuthGuard)
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Adjust credits for a user (service-to-service)' })
  @Access(Machine({ credential: 'key' }))
  async adjustCredits(
    @User() user: RequestUser,
    @Body(publicApiValidation()) body: AdjustCreditsDto,
  ) {
    // The guard takes a service key only; the same rule where credits change.
    if (!user.isService) {
      throw new ForbiddenException('Only service accounts can adjust credits');
    }
    // Scope the adjustment to the calling service's own credits — never a
    // body-supplied serviceId. Otherwise any service key could mint or drain
    // credits under another service's scope (write-access IDOR).
    const serviceId = user.serviceId;
    if (!body.userId) {
      throw new BadRequestException('userId is required');
    }
    return this.creditsService.adminAdjust({
      ...body,
      userId: body.userId,
      serviceId,
      description: body.description || 'service-adjust',
    });
  }

  @Get(':userId')
  @UseGuards(JwtOrServiceGuard)
  @ApiOperation({ summary: 'Get user balances (service-to-service)' })
  @Access(Machine({ credential: 'key' }), { enforced: false })
  async getUserBalances(@User() user: RequestUser, @Param('userId') userId: string) {
    // C4 fix: Non-service callers can only access their own balances
    if (!user.isService && userId !== user.userId) {
      throw new ForbiddenException('You can only access your own credit balances');
    }
    // Service callers get only their service-specific balance
    if (user.isService && user.serviceId) {
      return this.creditsService.getBalance(userId, user.serviceId);
    }
    return this.creditsService.getUserBalances(userId);
  }
}

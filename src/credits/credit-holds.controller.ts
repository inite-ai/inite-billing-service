import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiHeader,
  ApiOperation,
  ApiResponse,
  ApiSecurity,
  ApiBearerAuth,
  ApiTags,
} from '@nestjs/swagger';
import { RequestUser, User } from '../auth/decorators/user.decorator';
import { publicApiValidation } from '../common/pipes/public-api-validation.pipe';
import { SCOPE_CHECKOUT, ServiceScope } from '../service-api/service-token.guard';
import { CreditHoldsService } from './credit-holds.service';
import { MeteringService } from './metering.service';
import { ServiceCallerGuard } from './service-caller.guard';
import {
  CreateCreditHoldDto,
  CreditOwnerQuery,
  CreditUsageQuery,
  SettleCreditHoldDto,
} from './dto/credit-holds.dto';
import { Access, Machine } from '../common/access-policy';

/**
 * Credits for a service that meters LLM calls: reserve before the call
 * (`holds`), settle by what it used, release when it failed; and read the
 * customer's balance and usage. Service callers only — an `x-api-key` or a
 * `billing:checkout` service token — and always within the calling service's
 * own balances: the service comes from the credential, never the body.
 *
 * Registered before CreditsController so that `balance` and `usage` are not
 * taken for the `:userId` of GET /v1/credits/:userId.
 */
@ApiTags('Credits')
@ApiSecurity('x-api-key')
@ApiBearerAuth()
@UseGuards(ServiceCallerGuard)
@Access(Machine({ scope: SCOPE_CHECKOUT }), Machine({ credential: 'key' }))
@ServiceScope(SCOPE_CHECKOUT)
@Controller('v1/credits')
export class CreditHoldsController {
  constructor(
    private readonly holds: CreditHoldsService,
    private readonly metering: MeteringService,
  ) {}

  @Post('holds')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Reserve credits before a metered call' })
  @ApiResponse({
    status: 201,
    description: '{ holdId, status, amount, expiresAt, balanceAfterHold, … }',
  })
  @ApiResponse({ status: 402, description: 'code INSUFFICIENT_CREDITS: { required, available }' })
  @ApiResponse({ status: 403, description: 'code QUOTA_EXCEEDED: { quota }' })
  async create(@User() user: RequestUser, @Body(publicApiValidation()) body: CreateCreditHoldDto) {
    const serviceId = this.serviceOf(user);
    if (body.featureCode && !body.units) {
      throw new BadRequestException('units is required with featureCode');
    }
    return this.holds.create({ ...body, serviceId });
  }

  @Get('holds/:holdId')
  @ApiOperation({ summary: 'A hold of this service, as it stands' })
  async get(@User() user: RequestUser, @Param('holdId', new ParseUUIDPipe()) holdId: string) {
    return this.holds.get(this.serviceOf(user), holdId);
  }

  @Post('holds/:holdId/settle')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Charge a hold by what the call used; the rest goes back' })
  @ApiResponse({ status: 200, description: '{ holdId, usageId, charged, released, capped? }' })
  @ApiResponse({ status: 409, description: 'code HOLD_RELEASED | HOLD_EXPIRED' })
  async settle(
    @User() user: RequestUser,
    @Param('holdId', new ParseUUIDPipe()) holdId: string,
    @Body(publicApiValidation()) body: SettleCreditHoldDto,
  ) {
    return this.holds.settle(this.serviceOf(user), holdId, body ?? {});
  }

  @Post('holds/:holdId/release')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Give a hold back: the call failed or was not made' })
  @ApiResponse({ status: 200, description: '{ holdId, status, released }' })
  @ApiResponse({ status: 409, description: 'code HOLD_SETTLED' })
  async release(@User() user: RequestUser, @Param('holdId', new ParseUUIDPipe()) holdId: string) {
    return this.holds.release(this.serviceOf(user), holdId);
  }

  @Get('balance')
  @ApiOperation({ summary: "A customer's balance with this service: balance, held, available" })
  @ApiHeader({ name: 'x-api-key', required: false })
  async balance(@User() user: RequestUser, @Query(publicApiValidation()) query: CreditOwnerQuery) {
    return this.holds.balance(this.serviceOf(user), query.userId);
  }

  @Get('usage')
  @ApiOperation({ summary: "A customer's settled usage with this service, by feature or actor" })
  async usage(@User() user: RequestUser, @Query(publicApiValidation()) query: CreditUsageQuery) {
    const serviceId = this.serviceOf(user);
    const from = query.from ? new Date(query.from) : new Date(Date.now() - 30 * 86_400_000);
    const to = query.to ? new Date(query.to) : new Date();
    if (from > to) throw new BadRequestException('from is after to');
    const groupBy = query.groupBy ?? 'feature';
    const scope = {
      userId: query.userId,
      serviceId,
      from,
      to,
      ...(query.featureCode ? { featureCode: query.featureCode } : {}),
    };
    const items =
      groupBy === 'actor'
        ? await this.metering.getUsageByActor(scope)
        : await this.metering.getUsageBreakdown({ ...scope, groupBy: 'feature' });
    return { userId: query.userId, from, to, groupBy, items };
  }

  private serviceOf(user: RequestUser): string {
    // Both identities of the guard set it; without it there is no scope.
    if (!user?.isService || !user.serviceId) throw new ForbiddenException('Not a service');
    return user.serviceId;
  }
}

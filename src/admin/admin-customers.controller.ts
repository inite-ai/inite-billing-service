import {
  Controller,
  Get,
  Post,
  Put,
  Body,
  Param,
  Query,
  UseGuards,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { ApiTags, ApiOperation } from '@nestjs/swagger';
import { CreateEntitlementDto, UpdateEntitlementDto } from './dto/entitlement.dto';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { AdminOrdersService } from './services/admin-orders.service';
import { AdminUsersService } from './services/admin-users.service';
import { Access, Operator } from '../common/access-policy';
import { AdminActionSubject, plainValue } from '../security-events/admin-action.interceptor';

/** What customers hold: their accounts, orders and refunds, subscriptions, entitlements. */
@ApiTags('Admin')
@Controller('v1/admin')
@UseGuards(JwtAuthGuard, RolesGuard)
@Access(Operator())
@Roles('admin')
export class AdminCustomersController {
  constructor(
    private readonly ordersService: AdminOrdersService,
    private readonly usersService: AdminUsersService,
  ) {}

  // ─── Customers ────────────────────────────────────────────

  @Get('customers')
  @ApiOperation({ summary: 'List all customers (aggregated from orders)' })
  async getCustomers(
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('search') search?: string,
    @Query('sortBy') sortBy?: string,
    @Query('sortOrder') sortOrder?: string,
  ) {
    return this.usersService.getCustomers({
      page: page ? parseInt(page, 10) : undefined,
      limit: limit ? parseInt(limit, 10) : undefined,
      search: search || undefined,
      sortBy,
      sortOrder,
    });
  }

  @Get('customers/:userId')
  @ApiOperation({ summary: 'Get customer detail' })
  async getCustomerDetail(@Param('userId') userId: string) {
    return this.usersService.getCustomerDetail(userId);
  }

  // ─── Orders ────────────────────────────────────────────────

  @Get('orders')
  @ApiOperation({ summary: 'List all orders' })
  async getOrders(
    @Query('status') status?: string,
    @Query('userId') userId?: string,
    @Query('search') search?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('sortBy') sortBy?: string,
    @Query('sortOrder') sortOrder?: string,
  ) {
    return this.ordersService.getOrders({
      status,
      userId,
      search,
      page: page ? parseInt(page, 10) : undefined,
      limit: limit ? parseInt(limit, 10) : undefined,
      sortBy,
      sortOrder,
    });
  }

  @Get('orders/:id')
  @ApiOperation({ summary: 'Get order details' })
  async getOrderById(@Param('id') id: string) {
    return this.ordersService.getOrderById(id);
  }

  @Post('orders/:id/refund')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Refund an order' })
  async refundOrder(@Param('id') id: string) {
    return this.ordersService.refundOrder(id);
  }

  // ─── Subscriptions ────────────────────────────────────────

  @Get('subscriptions')
  @ApiOperation({ summary: 'List all subscriptions' })
  async getSubscriptions(
    @Query('status') status?: string,
    @Query('userId') userId?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('sortBy') sortBy?: string,
    @Query('sortOrder') sortOrder?: string,
  ) {
    return this.ordersService.getSubscriptions({
      status,
      userId,
      page: page ? parseInt(page, 10) : undefined,
      limit: limit ? parseInt(limit, 10) : undefined,
      sortBy,
      sortOrder,
    });
  }

  @Post('subscriptions/:id/cancel')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Force cancel a subscription' })
  async cancelSubscription(@Param('id') id: string) {
    return this.ordersService.cancelSubscription(id);
  }

  // ─── Entitlements ──────────────────────────────────────────

  @Get('entitlements')
  @ApiOperation({ summary: 'List all entitlements' })
  async getEntitlements(
    @Query('userId') userId?: string,
    @Query('status') status?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('sortBy') sortBy?: string,
    @Query('sortOrder') sortOrder?: string,
  ) {
    return this.usersService.getEntitlements({
      userId,
      status,
      page: page ? parseInt(page, 10) : undefined,
      limit: limit ? parseInt(limit, 10) : undefined,
      sortBy,
      sortOrder,
    });
  }

  @Post('entitlements')
  // No `:id`: the row of the action says who was granted access.
  @AdminActionSubject(({ body }) => ({
    targetType: 'user',
    targetId: typeof body?.userId === 'string' ? body.userId : null,
    details: { entitlement: plainValue(body?.key), expiresAt: plainValue(body?.expiresAt) },
  }))
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Create an entitlement manually' })
  async createEntitlement(@Body() body: CreateEntitlementDto) {
    return this.usersService.createEntitlement(body);
  }

  @Put('entitlements/:id')
  @ApiOperation({ summary: 'Update an entitlement' })
  async updateEntitlement(@Param('id') id: string, @Body() body: UpdateEntitlementDto) {
    return this.usersService.updateEntitlement(id, body);
  }

  @Post('entitlements/:id/revoke')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Revoke an entitlement' })
  async revokeEntitlement(@Param('id') id: string) {
    return this.usersService.revokeEntitlement(id);
  }
}

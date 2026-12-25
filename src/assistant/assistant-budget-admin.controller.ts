import { Body, Controller, Get, Put, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsInt, IsOptional, Max, Min } from 'class-validator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { AccessStore } from '../access/access-store';
import { Access, Operator } from '../common/access-policy';
import {
  ASSISTANT_BUDGET_MAX,
  AssistantBudgetSettingsService,
  DEFAULT_ASSISTANT_BUDGET,
} from './assistant-budget-settings.service';

/** Each limit is optional: the ones left out stay as they are. */
class UpdateAssistantBudgetDto {
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(ASSISTANT_BUDGET_MAX.requestsPerHour)
  requestsPerHour?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(ASSISTANT_BUDGET_MAX.requestsPerDay)
  requestsPerDay?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(ASSISTANT_BUDGET_MAX.tokensPerDay)
  tokensPerDay?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(ASSISTANT_BUDGET_MAX.demoRequestsPerHour)
  demoRequestsPerHour?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(ASSISTANT_BUDGET_MAX.demoRequestsPerDay)
  demoRequestsPerDay?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(ASSISTANT_BUDGET_MAX.demoTokensPerDay)
  demoTokensPerDay?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(ASSISTANT_BUDGET_MAX.demoAddressRequestsPerHour)
  demoAddressRequestsPerHour?: number;
}

@ApiTags('Admin')
@Controller('v1/admin/assistant/budget')
@UseGuards(JwtAuthGuard, RolesGuard)
@Access(Operator())
@Roles('admin')
export class AssistantBudgetAdminController {
  constructor(
    private readonly settings: AssistantBudgetSettingsService,
    private readonly store: AccessStore,
  ) {}

  private async view() {
    const settings = await this.settings.current();
    return {
      limits: settings.limits,
      updatedAt: settings.updatedAt,
      defaults: DEFAULT_ASSISTANT_BUDGET,
      max: ASSISTANT_BUDGET_MAX,
      // false: no REDIS_URL, so the limits and the counters live in one process.
      shared: this.store.shared,
    };
  }

  @Get()
  @ApiOperation({ summary: 'The assistant chat budget: requests and tokens a person may use' })
  getBudget() {
    return this.view();
  }

  @Put()
  @ApiOperation({ summary: 'Set limits of the assistant chat budget' })
  async updateBudget(@Body() body: UpdateAssistantBudgetDto) {
    await this.settings.update(body);
    return this.view();
  }
}

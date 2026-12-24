import { Body, Controller, Get, Put, Query, UseGuards } from '@nestjs/common';
import { DiscoveryService } from '@nestjs/core';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsIn, IsObject, IsOptional } from 'class-validator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { Access, Operator, declaredAccess } from '../common/access-policy';
import { AccessObservationsService } from './access-observations.service';
import { groupOf, routeKeyOf } from './access-routes';
import {
  ACCESS_POLICY_MODES,
  AccessSettingsService,
  DEFAULT_ACCESS_POLICY_MODE,
  type AccessPolicyMode,
} from './access-settings.service';
import { AccessStore } from './access-store';

class UpdateAccessSettingsDto {
  @IsOptional()
  @IsIn(ACCESS_POLICY_MODES as unknown as string[])
  mode?: AccessPolicyMode;

  /** Group name to mode; replaces the whole map. The names are checked against the routes. */
  @IsOptional()
  @IsObject()
  groups?: Record<string, AccessPolicyMode>;
}

interface GroupSummary {
  group: string;
  /** Routes with a declared policy. */
  routes: number;
  /** Of those, routes whose policy is a target the guards do not hold to yet. */
  targets: number;
}

@ApiTags('Admin')
@Controller('v1/admin/access')
@UseGuards(JwtAuthGuard, RolesGuard)
@Access(Operator())
@Roles('admin')
export class AccessAdminController {
  private groupList: GroupSummary[] | null = null;

  constructor(
    private readonly settings: AccessSettingsService,
    private readonly observations: AccessObservationsService,
    private readonly store: AccessStore,
    private readonly discovery: DiscoveryService,
  ) {}

  /** Every group that has a route with a declared policy. */
  private groups(): GroupSummary[] {
    if (this.groupList) return this.groupList;
    const groups = new Map<string, GroupSummary>();
    for (const wrapper of this.discovery.getControllers()) {
      const controller = wrapper.metatype;
      if (!controller?.prototype) continue;
      for (const name of Object.getOwnPropertyNames(controller.prototype)) {
        const handler = Object.getOwnPropertyDescriptor(controller.prototype, name)?.value;
        if (typeof handler !== 'function' || name === 'constructor') continue;
        const route = routeKeyOf(controller, handler);
        const declared = route && declaredAccess(handler, controller);
        if (!route || !declared) continue;
        const group = groupOf(route.path);
        const summary = groups.get(group) ?? { group, routes: 0, targets: 0 };
        summary.routes += 1;
        if (!declared.enforced) summary.targets += 1;
        groups.set(group, summary);
      }
    }
    this.groupList = [...groups.values()].sort((a, b) => a.group.localeCompare(b.group));
    return this.groupList;
  }

  private async view() {
    const settings = await this.settings.current();
    return {
      mode: settings.mode,
      groups: settings.groups,
      updatedAt: settings.updatedAt,
      defaultMode: DEFAULT_ACCESS_POLICY_MODE,
      modes: ACCESS_POLICY_MODES,
      // false: no REDIS_URL, so the setting and the counters live in one process.
      shared: this.store.shared,
      availableGroups: this.groups(),
    };
  }

  @Get('settings')
  @ApiOperation({ summary: 'ACCESS_POLICY_MODE and its per-group overrides' })
  getSettings() {
    return this.view();
  }

  @Put('settings')
  @ApiOperation({ summary: 'Set ACCESS_POLICY_MODE (off, observe, enforce), overall or per group' })
  async updateSettings(@Body() body: UpdateAccessSettingsDto) {
    await this.settings.update(
      body,
      this.groups().map((g) => g.group),
    );
    return this.view();
  }

  @Get('would-deny')
  @ApiOperation({
    summary:
      'Requests the declared policies would refuse, counted by route, principal kind and client',
  })
  async wouldDeny(@Query('days') days?: string) {
    const span = Math.min(Math.max(parseInt(days || '7', 10) || 7, 1), 40);
    const rows = await this.observations.wouldDeny(span);
    const byRoute = new Map<string, number>();
    for (const row of rows) byRoute.set(row.route, (byRoute.get(row.route) ?? 0) + row.count);
    return {
      days: span,
      total: rows.reduce((sum, row) => sum + row.count, 0),
      routes: [...byRoute.entries()]
        .map(([route, count]) => ({ route, group: groupOf(route.split(' ')[1] ?? ''), count }))
        .sort((a, b) => b.count - a.count || a.route.localeCompare(b.route)),
      rows: rows.map((row) => ({ ...row, group: groupOf(row.route.split(' ')[1] ?? '') })),
    };
  }
}

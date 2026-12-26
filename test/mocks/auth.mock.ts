import { Injectable, ExecutionContext } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';

@Injectable()
export class MockJwtAuthGuard extends AuthGuard('jwt') {
  static testUserId: string = '00000000-0000-0000-0000-000000000001';
  /**
   * `admin` here means the platform operator: the mock adds the operator
   * claim (`platformRole`) with it, as the real strategy leaves `admin` in
   * `roles` only for a token that carries it. What an organisation admin or a
   * demo persona gets is tested against the real strategy
   * (platform-admin-signal.spec.ts).
   */
  static testUserRoles: string[] = ['user'];
  /** Set to an agent's DID to act as a token an agent holds for the user (`act`). */
  static testActor: string | undefined = undefined;

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest();
    request.user = {
      userId: MockJwtAuthGuard.testUserId,
      roles: MockJwtAuthGuard.testUserRoles,
      ...(MockJwtAuthGuard.testUserRoles.includes('admin') ? { platformRole: 'superadmin' } : {}),
      email: 'test@example.com',
      ...(MockJwtAuthGuard.testActor ? { actor: MockJwtAuthGuard.testActor } : {}),
    };
    return true;
  }
}

/**
 * Stand-in for `JwtOrServiceGuard`. That guard accepts either a JWT or a
 * service API key, so specs that only override `JwtAuthGuard` leave it live
 * and every request to a dual-auth route 401s. It injects the same user as
 * `MockJwtAuthGuard` — e2e specs drive the JWT-user path.
 */
@Injectable()
export class MockJwtOrServiceGuard extends MockJwtAuthGuard {}

/**
 * Stand-in for `JwtOrServiceGuard` that injects what an MCP connector holds: a
 * token issued for billing's /mcp (RFC 8707) with `billing:account`. The
 * endpoint's McpResourceGuard requires both on every user token.
 */
@Injectable()
export class MockMcpConnectorGuard extends MockJwtAuthGuard {
  canActivate(context: ExecutionContext): boolean {
    super.canActivate(context);
    const request = context.switchToHttp().getRequest();
    const base = (process.env.FRONTEND_URL || 'https://billing.inite.ai').replace(/\/$/, '');
    request.user = { ...request.user, audience: [`${base}/mcp`], scopes: ['billing:account'] };
    return true;
  }
}

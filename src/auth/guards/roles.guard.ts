import { Injectable, CanActivate, ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ROLES_KEY } from '../decorators/roles.decorator';
import { PLATFORM_ROLES, isPlatformOperator } from '../platform-operator';

@Injectable()
export class RolesGuard implements CanActivate {
  constructor(private reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const requiredRoles = this.reflector.getAllAndOverride<string[]>(ROLES_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    if (!requiredRoles || requiredRoles.length === 0) {
      // Deny by default when @Roles() decorator is missing.
      // Every endpoint using RolesGuard MUST have a @Roles() decorator.
      return false;
    }

    const { user } = context.switchToHttp().getRequest();
    if (!user || !Array.isArray(user.roles)) {
      return false;
    }

    // A platform role is not read from `roles`: the identity provider writes
    // a person's role in their own organisation there, so `admin` in it says
    // nothing about this installation. Only the operator claim does.
    return requiredRoles.some((role) =>
      PLATFORM_ROLES.includes(role) ? isPlatformOperator(user) : user.roles.includes(role),
    );
  }
}

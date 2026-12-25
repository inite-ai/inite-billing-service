import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { ACCESS_POLICY_DENIED } from '../../common/access-policy';
import { isPlatformOperator } from '../platform-operator';

/**
 * Narrows what JwtOrServiceGuard admitted to a product's service key or an
 * operator of this installation: `@UseGuards(JwtOrServiceGuard,
 * ServiceOrOperatorGuard)`. A signed-in person who is not an operator is
 * refused. It authenticates nobody itself and must come after the guard that
 * does.
 */
@Injectable()
export class ServiceOrOperatorGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const { user } = context.switchToHttp().getRequest();
    if (user?.isService === true || isPlatformOperator(user)) return true;
    throw new ForbiddenException({
      statusCode: 403,
      error: ACCESS_POLICY_DENIED,
      message: 'This credential is not accepted on this route',
      reason: 'not_operator',
    });
  }
}

import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { ServiceAuthGuard } from '../auth/guards/service-auth.guard';
import { ServiceTokenGuard } from '../service-api/service-token.guard';

/**
 * A service, by either of its two identities: the static `x-api-key` of the
 * `Service` row (what POST /v1/credits/consume takes), or an INITE Auth
 * `client_credentials` token whose `client_id` is the service's
 * `authClientId` (what /v1/service-checkout takes; the route's
 * `@ServiceScope` applies). Never a person: a person's JWT is refused by both.
 *
 * With an `x-api-key` header the key decides and the token is not looked at,
 * so a wrong key is a 401 and never falls through to another identity.
 */
@Injectable()
export class ServiceCallerGuard implements CanActivate {
  constructor(
    private readonly key: ServiceAuthGuard,
    private readonly token: ServiceTokenGuard,
  ) {}

  canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();
    return request.headers?.['x-api-key']
      ? this.key.canActivate(context)
      : this.token.canActivate(context);
  }
}

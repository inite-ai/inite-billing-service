import {
  Injectable,
  ExecutionContext,
  ForbiddenException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AuthGuard } from '@nestjs/passport';
import { PrismaService } from '../../common/services/prisma.service';
import { findServiceByKey } from '../service-key';
import { refuseDemoWrite } from '../demo-session';
import { SessionTokens, takesResourceToken } from '../session-token';

/**
 * Guard that accepts either JWT token OR service API key
 * Used for endpoints that work with both user requests (JWT) and service-to-service (API key)
 *
 * The token has to be a first-party session (session-token.ts), except on a
 * route whose declared policy has a `token` door: there the route's own
 * resource guard decides which audience it takes.
 */
@Injectable()
export class JwtOrServiceGuard extends AuthGuard('jwt') {
  private readonly sessions: SessionTokens;

  constructor(
    private readonly prisma: PrismaService,
    config: ConfigService,
  ) {
    super();
    this.sessions = new SessionTokens(config);
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();
    const apiKey = request.headers['x-api-key'] as string;

    // Try service API key first
    if (apiKey) {
      const service = await findServiceByKey(this.prisma, apiKey, 'jwt-or-service');

      if (service && service.isActive) {
        request.user = {
          userId: null,
          roles: ['service'],
          isService: true,
          serviceId: service.id,
          serviceCode: service.code,
        };
        return true;
      }
    }

    // Try JWT
    try {
      const result = await super.canActivate(context);
      return result as boolean;
    } catch (error) {
      // A verified token that is refused is not a missing one.
      if (error instanceof ForbiddenException) throw error;
      throw new UnauthorizedException(
        'Authentication required: provide JWT token or service API key',
      );
    }
  }

  handleRequest(err: any, user: any, _info?: any, context?: ExecutionContext) {
    if (err || !user) {
      throw err || new UnauthorizedException('Authentication required');
    }
    if (!takesResourceToken(context)) this.sessions.require(user);
    // The token path only: a service key is the product's own identity.
    refuseDemoWrite(user, context?.switchToHttp().getRequest());
    return user;
  }
}

import { Injectable, ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AuthGuard } from '@nestjs/passport';
import { Observable } from 'rxjs';
import { refuseDemoWrite } from '../demo-session';
import { SessionTokens } from '../session-token';

/**
 * A person signed in to a first-party application. The strategy verified the
 * token; this guard also refuses one issued for another resource or held by
 * an application acting for the person (session-token.ts).
 */
@Injectable()
export class JwtAuthGuard extends AuthGuard('jwt') {
  private readonly sessions: SessionTokens;

  constructor(config: ConfigService) {
    super();
    this.sessions = new SessionTokens(config);
  }

  canActivate(context: ExecutionContext): boolean | Promise<boolean> | Observable<boolean> {
    return super.canActivate(context);
  }

  handleRequest(err: any, user: any, _info: any, context?: ExecutionContext) {
    if (err || !user) {
      throw err || new UnauthorizedException('Authentication required');
    }
    this.sessions.require(user);
    // Here, not in each controller: a route added behind this guard is
    // read-only for a demo session the day it is written.
    refuseDemoWrite(user, context?.switchToHttp().getRequest());
    return user;
  }
}

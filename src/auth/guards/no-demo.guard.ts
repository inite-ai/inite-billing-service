import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { refuseDemo } from '../demo-session';

/**
 * After a guard that put the user on the request: refuses a demo session on
 * every method, reads included. For surfaces that are one person's own, which
 * a persona shared by every visitor has no use for.
 */
@Injectable()
export class NoDemoGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    refuseDemo(context.switchToHttp().getRequest().user);
    return true;
  }
}

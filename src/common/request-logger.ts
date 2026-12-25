import { ConsoleLogger } from '@nestjs/common';
import { requestContext } from './request-context';

/**
 * Nest's console logger with the id of the request in flight beside the
 * context, so the lines of one request can be found by the `X-Request-Id`
 * its caller was given. Outside a request the line is as it was.
 */
export class RequestLogger extends ConsoleLogger {
  protected formatContext(context: string): string {
    const formatted = super.formatContext(context);
    const requestId = requestContext.getRequestId();
    return requestId ? `${formatted}[req:${requestId}] ` : formatted;
  }
}

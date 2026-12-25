import { ArgumentsHost, Catch, HttpException, Logger, Optional } from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import { randomUUID } from 'crypto';
import type { Request, Response } from 'express';
import { PROBLEM_CONTENT_TYPE } from './problem-catalogue';
import { describeException, problemDocument } from './problem';
import { ProblemSettingsService } from './problem-settings.service';
import { isRequestId, requestContext } from '../request-context';
import { recordHttpRefusal } from '../../security-events/http-refusal';

/**
 * Paths whose errors are another protocol's, answered as before. A request
 * under one of these is handed to Nest's own filter untouched: same status,
 * same body, same content type.
 *
 *  - `/mcp`, `/mcp/...`: the MCP endpoints. Their errors are JSON-RPC's and
 *    the transport's, and their 401/403 carry the RFC 6750 challenge.
 *  - `/.well-known/...`: OAuth protected-resource metadata (RFC 9728) and DID
 *    documents.
 *  - `/webhooks/...`, `/v1/notifications/webhooks/...`: payment and mail
 *    providers call these and read the status.
 *  - `/v1/x402/...`: x402's 402 and its headers are the protocol's own.
 *
 * A handler that writes its own response (x402's 402, the 409
 * `needs_approval` outcome, readiness's 503 report) does not throw, so it
 * never reaches a filter at all.
 */
export const PROTOCOL_PATHS: readonly RegExp[] = [
  /^\/mcp(\/|$)/,
  /^\/\.well-known\//,
  /^\/webhooks(\/|$)/,
  /^\/v1\/notifications\/webhooks(\/|$)/,
  /^\/v1\/x402(\/|$)/,
];

export function isProtocolPath(path: string): boolean {
  return PROTOCOL_PATHS.some((p) => p.test(path));
}

function pathOf(req: Request): string {
  const url = String(req.originalUrl ?? req.url ?? '');
  const end = url.indexOf('?');
  return end === -1 ? url : url.slice(0, end);
}

/**
 * Every error of the REST API as an RFC 9457 problem document
 * (`application/problem+json`), the old members beside the new ones while
 * PROBLEM_LEGACY_MEMBERS is on: see
 * problem.ts for the body and problem-catalogue.ts for the codes.
 *
 * A filter bound to a route (the MCP endpoints' challenge filters) runs
 * before this one and is not affected by it.
 */
@Catch()
export class ProblemDetailsFilter extends BaseExceptionFilter {
  private readonly log = new Logger('HttpError');

  // Optional: a test module that binds only the filter answers as the
  // default does, with the old members.
  constructor(@Optional() private readonly settings?: ProblemSettingsService) {
    super();
  }

  /** PROBLEM_LEGACY_MEMBERS. Anything that goes wrong asking is `on`. */
  private legacyMembers(): boolean {
    try {
      return this.settings?.legacyMembers() !== false;
    } catch {
      return true;
    }
  }

  catch(exception: unknown, host: ArgumentsHost): void {
    if (host.getType() !== 'http') return super.catch(exception, host);
    const http = host.switchToHttp();
    const req = http.getRequest<Request>();
    const res = http.getResponse<Response>();
    // A 401 or 403 is a security event, on a protocol path too.
    recordHttpRefusal(exception, req as any);
    const path = pathOf(req);
    if (isProtocolPath(path)) return super.catch(exception, host);

    const described = describeException(exception);
    if (!described) return super.catch(exception, host);

    // A stream that has begun cannot be answered a second time.
    if (res.headersSent) return super.catch(exception, host);

    // The id the request context gave this request (main.ts). Without a
    // context (a test that binds only the filter): the caller's, or a new one.
    const given = req.headers?.['x-request-id'];
    const requestId = requestContext.getRequestId() ?? (isRequestId(given) ? given : randomUUID());

    if (described.status >= 500) this.record(exception, req, path, described.status, requestId);

    const body = problemDocument(exception, described, `urn:uuid:${requestId}`, {
      legacyMembers: this.legacyMembers(),
    });
    if (!res.getHeader('X-Request-Id')) res.setHeader('X-Request-Id', requestId);
    res.status(described.status);
    // Set before json(): Express keeps a content type that is already there.
    res.setHeader('Content-Type', `${PROBLEM_CONTENT_TYPE}; charset=utf-8`);
    res.json(body);
  }

  /** The real error, for whoever has the request id. Never throws. */
  private record(
    exception: unknown,
    req: Request,
    path: string,
    status: number,
    requestId: string,
  ): void {
    try {
      const error = exception instanceof Error ? exception : null;
      this.log.error(
        JSON.stringify({
          event: 'http.server_error',
          request_id: requestId,
          method: req.method,
          // The route's pattern where there is one: a path can carry an id.
          route: (req as Request & { route?: { path?: string } }).route?.path ?? path,
          status,
          error_class: error?.constructor?.name ?? typeof exception,
          message: error?.message ?? String(exception),
        }),
        exception instanceof HttpException ? undefined : error?.stack,
      );
    } catch {
      // The answer matters more than the line about it.
    }
  }
}

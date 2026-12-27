import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import type { NextFunction, Request, Response } from 'express';

/**
 * What is known about the request in flight, kept in AsyncLocalStorage so the
 * logger, the error filter and the security event emitter read the same
 * request id without it being passed through every call.
 *
 * Set by `requestContextMiddleware`, in main.ts right after the middleware
 * that resolves the client address.
 * Undefined outside a request (a worker, a cron job, a unit test).
 */
export interface RequestData {
  requestId: string;
  /** The client address as `clientIpMiddleware` resolved it (`req.ip`, client-ip.ts). */
  ip?: string;
  userAgent?: string;
  /**
   * The request itself, read late: the guards put the verified principal on
   * `user` and the router puts the matched pattern on `route` after this
   * context is opened.
   */
  request?: RequestLike;
  /** A refusal of this request has been recorded: it is not recorded twice. */
  refusalRecorded?: boolean;
}

export interface RequestLike {
  method?: string;
  user?: Record<string, any> | null;
  route?: { path?: unknown };
  params?: Record<string, unknown>;
}

const storage = new AsyncLocalStorage<RequestData>();

export const requestContext = {
  run<T>(data: RequestData, fn: () => T): T {
    return storage.run(data, fn);
  },
  get(): RequestData | undefined {
    return storage.getStore();
  },
  getRequestId(): string | undefined {
    return storage.getStore()?.requestId;
  },
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A request id as this service accepts and writes one: a UUID. */
export function isRequestId(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}

function v4Internal(ip: string): boolean {
  const [a = 0, b = 0] = ip.split('.').map(Number);
  return (
    a === 127 ||
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254)
  );
}

/**
 * Whether the peer of the connection is the reverse proxy or another host of
 * the internal network: a loopback, private or link-local address. This is
 * the socket's address, never a forwarded header.
 */
export function isInternalPeer(address: string | undefined | null): boolean {
  if (!address) return false;
  const ip = address.replace(/^::ffff:/i, '').split('%')[0];
  if (isIP(ip) === 4) return v4Internal(ip);
  if (isIP(ip) !== 6) return false;
  const lower = ip.toLowerCase();
  return lower === '::1' || /^f[cd]/.test(lower) || /^fe[89ab]/.test(lower);
}

/**
 * The id of a request: the `X-Request-Id` it arrived with when that is a
 * UUID and the connection comes from the proxy or the internal network,
 * otherwise a new one. A caller that connects directly from outside cannot
 * choose the id its request is logged under.
 *
 * A proxy that passes a client's own header through passes it here too; the
 * UUID form is what bounds that: nothing else reaches a log line or a row.
 */
export function requestIdFor(header: unknown, peerAddress: string | undefined | null): string {
  return isRequestId(header) && isInternalPeer(peerAddress) ? header : randomUUID();
}

/**
 * Opens the request context and puts `X-Request-Id` on the response, whatever
 * the response turns out to be. Registered before everything but
 * `clientIpMiddleware`, so a request refused by the body parser or answered
 * 404 carries it too.
 */
export function requestContextMiddleware(req: Request, res: Response, next: NextFunction): void {
  const requestId = requestIdFor(req.headers['x-request-id'], req.socket?.remoteAddress);
  res.setHeader('X-Request-Id', requestId);
  const userAgent = req.headers['user-agent'];
  requestContext.run(
    {
      requestId,
      ip: req.ip,
      userAgent: typeof userAgent === 'string' ? userAgent : undefined,
      request: req as unknown as RequestLike,
    },
    () => next(),
  );
}

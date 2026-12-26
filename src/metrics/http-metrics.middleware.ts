import type { NextFunction, Request, Response } from 'express';
import { metrics, statusClass } from './metrics';

/**
 * Times every request and records it under the pattern of the route that
 * answered (`/v1/orders/:id`), read when the response is finished: the router
 * has matched by then. A request no route matched is `unmatched`, so a scan
 * of made-up paths is one series and not one per path.
 */
export function httpMetricsMiddleware(req: Request, res: Response, next: NextFunction): void {
  const started = process.hrtime.bigint();
  res.once('finish', () => {
    const pattern = (req as { route?: { path?: unknown } }).route?.path;
    metrics.httpRequests.observe(
      {
        method: req.method,
        route: typeof pattern === 'string' && pattern ? pattern : 'unmatched',
        status_class: statusClass(res.statusCode),
      },
      Number(process.hrtime.bigint() - started) / 1e9,
    );
  });
  next();
}

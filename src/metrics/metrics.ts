import { monitorEventLoopDelay } from 'node:perf_hooks';
import { Counter, Gauge, Histogram, Registry } from './registry';

/**
 * Every metric of the service, in one place: `GET /metrics` writes them out.
 *
 * They are kept by the process, not by a Nest provider, like the request
 * context and the security event emitter: the outbox publisher, the queue
 * workers and the HTTP middleware count without anything being threaded
 * through their constructors, and a unit test that builds a service by hand
 * needs nothing extra.
 *
 * Labels are names from closed lists only (a route pattern, an event type, a
 * rail, an outcome). No user id, order id, amount, address or message is a
 * label: those questions are answered from the tables and the events.
 */
export const registry = new Registry();

const SECONDS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30];

export const metrics = {
  /** Every HTTP request, by the pattern of the route that answered it. */
  httpRequests: registry.register(
    new Histogram(
      'http_request_duration_seconds',
      'Duration of HTTP requests by method, route pattern and status class',
      ['method', 'route', 'status_class'],
      SECONDS,
    ),
  ),

  /**
   * A committed `billing.*` event leaving the outbox: a payment that
   * succeeded, failed or was refunded, credits granted or revoked, an
   * entitlement, a subscription change. Counted once, when the event is
   * done with, so an event of a rolled-back transaction is never counted.
   */
  billingEvents: registry.register(
    new Counter(
      'billing_events_total',
      'Committed billing events done with by the outbox, by event type and whether a service received them',
      ['event', 'outcome'],
    ),
  ),

  /** One failed attempt to deliver an event to its service. */
  eventDeliveryFailures: registry.register(
    new Counter(
      'billing_event_delivery_failures_total',
      'Failed attempts to deliver a billing event to its service, by event type and reason',
      ['event', 'reason'],
    ),
  ),

  /** A provider webhook job that the queue finished or failed. */
  webhookJobs: registry.register(
    new Counter(
      'billing_webhook_jobs_total',
      'Provider webhook jobs by rail and outcome (failed counts every failed attempt)',
      ['rail', 'outcome'],
    ),
  ),

  securityEvents: registry.register(
    new Counter('security_events_total', 'Security events written, by catalogue name and outcome', [
      'event',
      'outcome',
    ]),
  ),

  securityEventWriteFailures: registry.register(
    new Counter(
      'security_event_write_failures_total',
      'Security events whose row could not be stored (the log line exists)',
      ['event'],
    ),
  ),

  /** Connected by the scrape to the backlog the health module already counts. */
  backlog: registry.register(
    new Gauge(
      'billing_backlog_items',
      'Outbox events and provider webhooks waiting or given up on',
      ['queue', 'state'],
      () => [],
    ),
  ),

  backlogOldest: registry.register(
    new Gauge(
      'billing_backlog_oldest_pending_seconds',
      'Age of the oldest waiting outbox event or provider webhook',
      ['queue'],
      () => [],
    ),
  ),
};

/** `2xx`, `4xx`, ... */
export const statusClass = (status: number): string =>
  status >= 100 && status < 600 ? `${Math.floor(status / 100)}xx` : 'other';

// What the process itself says: enough to see a leak or a blocked loop.
const startedAt = Date.now();
let loopDelay: ReturnType<typeof monitorEventLoopDelay> | null = null;

/** Start sampling the event loop. Called once the application is up; unref'd by Node. */
export function startProcessMetrics(): void {
  if (loopDelay) return;
  loopDelay = monitorEventLoopDelay({ resolution: 20 });
  loopDelay.enable();
}

export function stopProcessMetrics(): void {
  loopDelay?.disable();
  loopDelay = null;
}

registry.register(
  new Gauge('process_uptime_seconds', 'Seconds since the process started', [], () => [
    { value: Math.round((Date.now() - startedAt) / 1000) },
  ]),
);
registry.register(
  new Gauge('process_resident_memory_bytes', 'Resident memory of the process', [], () => [
    { value: process.memoryUsage().rss },
  ]),
);
registry.register(
  new Gauge('nodejs_heap_used_bytes', 'Heap in use', [], () => [
    { value: process.memoryUsage().heapUsed },
  ]),
);
registry.register(
  new Gauge(
    'nodejs_eventloop_lag_p99_seconds',
    'Event loop delay, 99th percentile since the previous scrape',
    [],
    () => {
      if (!loopDelay) return [];
      const p99 = loopDelay.percentile(99) / 1e9;
      loopDelay.reset();
      return [{ value: Number.isFinite(p99) ? p99 : 0 }];
    },
  ),
);

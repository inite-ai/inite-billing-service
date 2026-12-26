import { requestContext } from '../common/request-context';
import { metaOf, type SecurityEvent, type SecurityEventRecord } from './catalogue';
import { toSecurityEventRecord } from './security-event-record';
import { metrics } from '../metrics/metrics';

/** Where an event goes. The line is always written; the rest is connected by SecurityEventsService. */
export interface SecurityEventSinks {
  /** One line of JSON on stdout: what a log shipper carries off the host. */
  write: (line: string) => void;
  /** The `security_events` table. A rejection is reported, never thrown at the caller. */
  persist?: (record: SecurityEventRecord) => Promise<unknown>;
  persistFailed?: (record: SecurityEventRecord, error: unknown) => void;
}

const toStdout = (line: string): void => void process.stdout.write(`${line}\n`);
let sinks: SecurityEventSinks = { write: toStdout };

/** Connect (or, in a test, replace) the sinks. Returns the previous ones. */
export function connectSecurityEventSinks(next: Partial<SecurityEventSinks>): SecurityEventSinks {
  const previous = sinks;
  sinks = { ...sinks, ...next };
  return previous;
}

export function resetSecurityEventSinks(to: SecurityEventSinks = { write: toStdout }): void {
  sinks = to;
  seen.clear();
}

/** The log line of an event: its record, marked so a shipper can select the stream. */
export function securityEventLine(record: SecurityEventRecord, at: Date = new Date()): string {
  return JSON.stringify({ stream: 'security_event', ts: at.toISOString(), ...record });
}

/** Write the line of a record that is already stored (a change-class event). Never throws. */
export function writeSecurityEventLine(record: SecurityEventRecord): void {
  try {
    sinks.write(securityEventLine(record));
    metrics.securityEvents.inc({ event: record.event, outcome: record.outcome });
  } catch {
    // The row is the record; the line is its copy.
  }
}

/**
 * The volume rule. An event the catalogue marks `sampled: N` is written at
 * most N times a minute for one event, route and network (/24 or /64). Past
 * that it is dropped, so a flood from one network cannot fill the table,
 * while a wave from many networks is recorded request by request.
 */
const SAMPLE_WINDOW_MS = 60_000;
const SAMPLE_KEYS_MAX = 10_000;
const seen = new Map<string, { since: number; count: number }>();

function overSample(record: SecurityEventRecord, now: number): boolean {
  const perWindow = metaOf(record.event).sampled;
  if (!perWindow) return false;
  const key = `${record.event}|${record.route ?? ''}|${record.ipNet ?? 'none'}`;
  const entry = seen.get(key);
  if (!entry || now - entry.since >= SAMPLE_WINDOW_MS) {
    if (seen.size >= SAMPLE_KEYS_MAX) seen.clear();
    seen.set(key, { since: now, count: 1 });
    return false;
  }
  entry.count += 1;
  return entry.count > perWindow;
}

/**
 * The best-effort emitter: the event is written as a JSON line and stored.
 * Never throws and never waits for the database: recording a refusal must
 * not fail or slow the answer to it. A change-class event goes through
 * `SecurityEventsService.withChange` instead, which does wait and does fail.
 */
export function emitSecurityEvent(event: SecurityEvent): void {
  try {
    const record = toSecurityEventRecord(event);
    if (metaOf(record.event).refusal) {
      const ctx = requestContext.get();
      if (ctx) ctx.refusalRecorded = true;
    }
    if (overSample(record, Date.now())) return;
    sinks.write(securityEventLine(record));
    metrics.securityEvents.inc({ event: record.event, outcome: record.outcome });
    sinks.persist?.(record).catch((error: unknown) => sinks.persistFailed?.(record, error));
  } catch {
    // An event that cannot be built is dropped: the action it describes goes on.
  }
}

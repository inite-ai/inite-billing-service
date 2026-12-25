import { Injectable, Logger } from '@nestjs/common';
import { AccessStore } from './access-store';

/**
 * The record of requests a declared policy would refuse: one structured log
 * line (`access.would_deny`) and one counter per day, route, principal kind,
 * client and reason.
 *
 * What is written names the kind of caller and never the caller: no subject,
 * no e-mail address, no token, no key. A client id is the public identifier
 * of an OAuth client (or a product's code), cut to a plain short string.
 */
export interface WouldDeny {
  route: string;
  group: string;
  mode: 'observe' | 'enforce';
  /** The policy on one line. */
  policy: string;
  /** `false` when the route's policy is a target its guards do not hold to yet. */
  enforced: boolean;
  principal: string;
  audience: string;
  clientId: string | null;
  act: boolean;
  emailVerified: boolean;
  reason: string;
}

export interface WouldDenyRow {
  route: string;
  principal: string;
  client: string | null;
  reason: string;
  count: number;
  /** The last day (UTC) it was seen. */
  lastSeen: string;
}

const KEY_PREFIX = 'access-policy:would-deny:';
/** Counters are kept a little over a billing cycle. */
const KEEP_DAYS = 40;
/** Past this many distinct counters in one day, the client is no longer told apart. */
const MAX_FIELDS_PER_DAY = 5_000;
/** One log line per distinct refusal per minute; the counter counts them all. */
const LOG_EVERY_MS = 60_000;
const MAX_LOG_KEYS = 10_000;
/** How long the counters are not written after a write failed. */
const STORE_PAUSE_MS = 30_000;

const day = (at: Date) => at.toISOString().slice(0, 10);

@Injectable()
export class AccessObservationsService {
  private readonly logger = new Logger('AccessPolicy');
  private readonly lastLogged = new Map<string, { at: number; suppressed: number }>();
  private pausedUntil = 0;
  private readonly seen = { day: '', fields: new Set<string>(), full: false };

  constructor(private readonly store: AccessStore) {}

  /** Never throws and is never awaited by a request. */
  record(event: WouldDeny, now = new Date()): void {
    try {
      this.log(event, now.getTime());
      // After a failed write the store is left alone for a while: with it
      // down, requests must not each leave a write waiting on its timeout.
      if (now.getTime() < this.pausedUntil) return;
      void this.count(event, now).catch((error) => {
        this.pausedUntil = now.getTime() + STORE_PAUSE_MS;
        this.logger.debug(`would-deny counter not written: ${error?.name ?? 'Error'}`);
      });
    } catch (error: any) {
      this.logger.debug(`would-deny not recorded: ${error?.message}`);
    }
  }

  private log(event: WouldDeny, now: number): void {
    const key = [event.route, event.principal, event.audience, event.clientId, event.reason].join(
      '|',
    );
    const last = this.lastLogged.get(key);
    if (last && now - last.at < LOG_EVERY_MS) {
      last.suppressed += 1;
      return;
    }
    if (!last && this.lastLogged.size >= MAX_LOG_KEYS) this.lastLogged.clear();
    this.lastLogged.set(key, { at: now, suppressed: 0 });
    this.logger.warn(
      JSON.stringify({
        event: 'access.would_deny',
        mode: event.mode,
        route: event.route,
        group: event.group,
        policy: event.policy,
        policy_enforced_by_guards: event.enforced,
        principal: event.principal,
        audience: event.audience,
        client_id: event.clientId,
        act: event.act,
        email_verified: event.emailVerified,
        reason: event.reason,
        ...(last?.suppressed ? { repeats_not_logged: last.suppressed } : {}),
      }),
    );
  }

  private async count(event: WouldDeny, now: Date): Promise<void> {
    const today = day(now);
    if (this.seen.day !== today) {
      this.seen.day = today;
      this.seen.fields = new Set();
      this.seen.full = false;
    }
    const key = `${KEY_PREFIX}${today}`;
    let field = JSON.stringify([event.route, event.principal, event.clientId, event.reason]);
    if (!this.seen.fields.has(field)) {
      // A new counter: client ids can be registered without limit, the routes,
      // kinds and reasons cannot. Past the cap the client is folded into one.
      // One size read per new counter, so at most the cap of them a day.
      this.seen.full ||= (await this.store.size(key)) >= MAX_FIELDS_PER_DAY;
      if (this.seen.full) {
        field = JSON.stringify([event.route, event.principal, 'other', event.reason]);
      } else {
        this.seen.fields.add(field);
      }
    }
    await this.store.increment(key, field, KEEP_DAYS * 86_400);
  }

  /** The counters of the last `days` days (today included), largest first. */
  async wouldDeny(days: number, now = new Date()): Promise<WouldDenyRow[]> {
    const rows = new Map<string, WouldDenyRow>();
    for (let back = 0; back < days; back += 1) {
      const date = day(new Date(now.getTime() - back * 86_400_000));
      const counters = await this.store.readHash(`${KEY_PREFIX}${date}`);
      for (const [field, count] of Object.entries(counters)) {
        let parts: unknown;
        try {
          parts = JSON.parse(field);
        } catch {
          continue;
        }
        if (!Array.isArray(parts) || parts.length !== 4) continue;
        const [route, principal, client, reason] = parts;
        const row = rows.get(field);
        if (row) {
          row.count += count;
        } else {
          rows.set(field, {
            route: String(route),
            principal: String(principal),
            client: client === null ? null : String(client),
            reason: String(reason),
            count,
            lastSeen: date,
          });
        }
      }
    }
    return [...rows.values()].sort((a, b) => b.count - a.count || a.route.localeCompare(b.route));
  }
}

import { BadRequestException, Injectable, Logger, Optional } from '@nestjs/common';
import { SecurityEventsService } from '../security-events/security-events.service';
import { AccessStore } from './access-store';

/**
 * ACCESS_POLICY_MODE: what the service does with a request that a route's
 * declared policy would refuse.
 *
 *  - `off`      nothing: the policy is not looked at.
 *  - `observe`  the request goes through unchanged and is counted (default).
 *  - `enforce`  the request is refused with 403 `access_policy_denied`.
 *
 * A runtime setting, changed by an operator in the admin console
 * (PUT /v1/admin/access/settings) and stored where every instance reads it.
 * `groups` overrides the mode for one group of routes (the first path segment
 * after `/v1`: `checkout`, `subscriptions`, `admin`, ...), so enforcement can
 * be switched on one group at a time.
 *
 * A request never waits for the store. The value is kept in this process
 * and re-read in the background once it is older than REFRESH_MS, so a
 * change made on another instance arrives within that time. While the store
 * cannot be read, the last value read stays in force. Only the first read of
 * a process is waited for, and for no longer than FIRST_READ_WAIT_MS: a
 * process that has read nothing yet runs in the default, `observe`.
 */
export const ACCESS_POLICY_MODES = ['off', 'observe', 'enforce'] as const;
export type AccessPolicyMode = (typeof ACCESS_POLICY_MODES)[number];
export const DEFAULT_ACCESS_POLICY_MODE: AccessPolicyMode = 'observe';

export interface AccessPolicySettings {
  mode: AccessPolicyMode;
  groups: Record<string, AccessPolicyMode>;
  updatedAt: string | null;
}

const SETTINGS_KEY = 'access-policy:settings';
const REFRESH_MS = 15_000;
const FIRST_READ_WAIT_MS = 300;
const GROUP = /^[a-z0-9][a-z0-9._-]{0,39}$/;

const isMode = (value: unknown): value is AccessPolicyMode =>
  typeof value === 'string' && (ACCESS_POLICY_MODES as readonly string[]).includes(value);

/** Stored settings as they may be used: anything malformed falls back to the default. */
export function parseSettings(raw: string | null): AccessPolicySettings {
  const fallback: AccessPolicySettings = {
    mode: DEFAULT_ACCESS_POLICY_MODE,
    groups: {},
    updatedAt: null,
  };
  if (!raw) return fallback;
  try {
    const stored = JSON.parse(raw);
    if (!stored || typeof stored !== 'object') return fallback;
    const groups = Object.fromEntries(
      Object.entries(
        stored.groups && typeof stored.groups === 'object' ? stored.groups : {},
      ).filter(([group, mode]) => GROUP.test(group) && isMode(mode)),
    ) as Record<string, AccessPolicyMode>;
    return {
      mode: isMode(stored.mode) ? stored.mode : DEFAULT_ACCESS_POLICY_MODE,
      groups,
      updatedAt: typeof stored.updatedAt === 'string' ? stored.updatedAt : null,
    };
  } catch {
    return fallback;
  }
}

/** The per-group overrides as an event carries them: `group:checkout: enforce`. */
const groupModes = (groups: Record<string, AccessPolicyMode>): Record<string, string> =>
  Object.fromEntries(Object.entries(groups).map(([group, mode]) => [`group:${group}`, mode]));

@Injectable()
export class AccessSettingsService {
  private readonly logger = new Logger(AccessSettingsService.name);
  private cached: AccessPolicySettings = parseSettings(null);
  private readAt = 0;
  private reading: Promise<void> | null = null;

  // Optional for a test that builds the service by hand; the application
  // always provides it (SecurityEventsModule is global).
  constructor(
    private readonly store: AccessStore,
    @Optional() private readonly securityEvents?: SecurityEventsService,
  ) {}

  /**
   * The settings in hand. Starts a re-read when they are older than
   * REFRESH_MS and does not wait for it, except for the first read of the
   * process, which is waited for briefly. Never throws.
   */
  async current(): Promise<AccessPolicySettings> {
    if (Date.now() - this.readAt >= REFRESH_MS && !this.reading) {
      // Stamped before the read: a store that is slow or down is asked once
      // per REFRESH_MS, not once per request.
      const first = this.readAt === 0;
      this.readAt = Date.now();
      this.reading = this.read().finally(() => (this.reading = null));
      if (first) {
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([
          this.reading,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, FIRST_READ_WAIT_MS);
            timer.unref?.();
          }),
        ]);
        clearTimeout(timer);
      }
    }
    return this.cached;
  }

  private async read(): Promise<void> {
    try {
      this.cached = parseSettings(await this.store.get(SETTINGS_KEY));
    } catch (error: any) {
      // The last value read stays.
      this.logger.warn(`access policy settings could not be read: ${error?.name ?? 'Error'}`);
    }
  }

  /** The mode for a group of routes: its own override, or the general mode. */
  async modeFor(group: string): Promise<AccessPolicyMode> {
    const settings = await this.current();
    return settings.groups[group] ?? settings.mode;
  }

  /**
   * Replaces what is given: `mode`, and/or the whole map of group overrides.
   * `knownGroups` are the groups that have routes; any other name is refused.
   */
  async update(
    change: { mode?: unknown; groups?: unknown },
    knownGroups: readonly string[],
  ): Promise<AccessPolicySettings> {
    const before = parseSettings(await this.store.get(SETTINGS_KEY));
    const next: AccessPolicySettings = { ...before, updatedAt: new Date().toISOString() };
    if (change.mode !== undefined) {
      if (!isMode(change.mode)) {
        throw new BadRequestException(`mode is one of: ${ACCESS_POLICY_MODES.join(', ')}`);
      }
      next.mode = change.mode;
    }
    if (change.groups !== undefined) {
      if (!change.groups || typeof change.groups !== 'object' || Array.isArray(change.groups)) {
        throw new BadRequestException('groups is a map of group name to mode');
      }
      const groups: Record<string, AccessPolicyMode> = {};
      for (const [group, mode] of Object.entries(change.groups)) {
        if (!knownGroups.includes(group)) {
          throw new BadRequestException(`Unknown route group: ${group.slice(0, 40)}`);
        }
        if (!isMode(mode)) {
          throw new BadRequestException(
            `The mode of ${group} is one of: ${ACCESS_POLICY_MODES.join(', ')}`,
          );
        }
        groups[group] = mode;
      }
      next.groups = groups;
    }
    // Recorded as `setting.changed`, old and new, with the write: a change
    // that cannot be recorded is not made.
    const write = () => this.store.set(SETTINGS_KEY, JSON.stringify(next));
    if (this.securityEvents) {
      await this.securityEvents.withChange(
        {
          event: 'setting.changed',
          key: 'ACCESS_POLICY_MODE',
          old: { mode: before.mode, ...groupModes(before.groups) },
          new: { mode: next.mode, ...groupModes(next.groups) },
        },
        write,
      );
    } else {
      await write();
    }
    this.cached = next;
    this.readAt = Date.now();
    this.logger.warn(
      `access policy mode set: ${JSON.stringify({ mode: next.mode, groups: next.groups })}`,
    );
    return next;
  }
}

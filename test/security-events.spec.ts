import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { demoRefusal } from '../src/auth/demo-session';
import { findServiceByKey } from '../src/auth/service-key';
import { AccessSettingsService } from '../src/access/access-settings.service';
import { AccessStore } from '../src/access/access-store';
import { ProblemSettingsService } from '../src/common/problem/problem-settings.service';
import { isInternalPeer, requestContext, requestIdFor } from '../src/common/request-context';
import { RequestLogger } from '../src/common/request-logger';
import {
  SECURITY_EVENT_NAMES,
  VOLUME_EVENT_NAMES,
  metaOf,
  type SecurityEventRecord,
} from '../src/security-events/catalogue';
import {
  connectSecurityEventSinks,
  emitSecurityEvent,
  resetSecurityEventSinks,
} from '../src/security-events/emit';
import { recordHttpRefusal, refusalReason } from '../src/security-events/http-refusal';
import { actorOf, toSecurityEventRecord } from '../src/security-events/security-event-record';
import {
  DEFAULT_RETENTION_DAYS,
  DEFAULT_VOLUME_RETENTION_DAYS,
  SecurityEventsSettingsService,
  parseSecurityEventsSettings,
} from '../src/security-events/security-events-settings.service';
import { SecurityEventsRetention } from '../src/security-events/security-events.retention';
import { SecurityEventsService } from '../src/security-events/security-events.service';
import { SecurityEventsStore, whereOf } from '../src/security-events/security-events.store';
import {
  normalizeIp,
  scrubDetails,
  scrubText,
  serviceKeyRef,
  subnetOf,
  userAgentHash,
} from '../src/security-events/scrub';

/**
 * The security event emitter, without a database: what a row may hold, the
 * two write classes, the request id rule and retention.
 */
const config = { get: () => undefined } as any;

/**
 * A stand-in for Prisma's interactive transaction: what `fn` wrote through
 * `tx` is kept only when `fn` resolves, as a real transaction would.
 */
function fakeDb(options: { failInsert?: boolean } = {}) {
  const committed = { events: [] as any[], services: new Map<string, string>([['svc', 'old']]) };
  const prisma = {
    securityEvent: {
      create: jest.fn(async ({ data }: any) => {
        if (options.failInsert) throw new Error('insert refused\nwith a second line');
        committed.events.push(data);
      }),
    },
    $transaction: jest.fn(async (fn: (tx: any) => Promise<unknown>) => {
      const events: any[] = [];
      const services = new Map(committed.services);
      const tx = {
        securityEvent: {
          create: async ({ data }: any) => {
            if (options.failInsert) throw new Error('insert refused');
            events.push(data);
          },
        },
        service: { set: (id: string, key: string) => services.set(id, key) },
      };
      const result = await fn(tx);
      committed.events.push(...events);
      committed.services = services;
      return result;
    }),
  };
  return { prisma, committed: () => committed };
}

function build(options: { failInsert?: boolean } = {}) {
  const db = fakeDb(options);
  const store = new SecurityEventsStore(db.prisma as any);
  const service = new SecurityEventsService(db.prisma as any, store, config);
  const lines: any[] = [];
  connectSecurityEventSinks({ write: (line) => lines.push(JSON.parse(line)) });
  return { ...db, store, service, lines };
}

afterEach(() => resetSecurityEventSinks());

describe('what a row may hold', () => {
  it('drops members that name a secret and redacts tokens, keys and addresses in text', () => {
    const clean = scrubDetails({
      apiKey: 'sk_0123456789abcdef0123456789abcdef',
      webhookSecret: 'whsec_abcdefabcdefabcdef',
      authorization: 'Bearer abc',
      email: 'Person@Example.com',
      note: 'key sk_0123456789abcdef0123456789abcdef of person@example.com eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ4In0.sig',
      secretsRotated: 2,
      nested: { password: 'x', kept: 'yes' },
    }) as Record<string, any>;

    expect(Object.keys(clean).sort()).toEqual(['emailHash', 'nested', 'note', 'secretsRotated']);
    expect(clean.nested).toEqual({ kept: 'yes' });
    expect(clean.note).not.toMatch(/sk_0123|person@|eyJ/);
    expect(clean.note).toContain('@example.com');
    expect(clean.emailHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('keeps a value from forging a second log line and bounds its length', () => {
    expect(scrubText('a\n{"stream":"security_event"}')).not.toContain('\n');
    expect(scrubText('x'.repeat(500))).toHaveLength(200);
    expect(scrubDetails({})).toBeNull();
  });

  it('a presented key becomes a short keyed reference, the same for the same key', async () => {
    const ref = await serviceKeyRef('sk_wrong');
    expect(ref).toMatch(/^[0-9a-f]{12}$/);
    expect(await serviceKeyRef('sk_wrong')).toBe(ref);
    expect(await serviceKeyRef('sk_other')).not.toBe(ref);
  });

  it('an address is stored with its network; a user agent only as a hash', () => {
    expect(normalizeIp('::ffff:203.0.113.9')).toBe('203.0.113.9');
    expect(normalizeIp('unknown')).toBeNull();
    expect(subnetOf('203.0.113.9')).toBe('203.0.113.0/24');
    expect(subnetOf('2001:db8:1:2:3:4:5:6')).toBe('2001:db8:1:2::/64');
    expect(subnetOf('::1')).toBe('0:0:0:0::/64');
    expect(userAgentHash('curl/8')).toMatch(/^[0-9a-f]{16}$/);
    expect(userAgentHash(undefined)).toBeNull();
  });

  it('names the actor from the verified claims', () => {
    expect(actorOf(null)).toEqual({ kind: 'anonymous' });
    expect(actorOf({ isService: true, serviceCode: 'atlas' })).toMatchObject({
      kind: 'api_key',
      clientId: 'atlas',
    });
    expect(actorOf({ isService: true, clientId: 'svc-client' }).kind).toBe('machine');
    expect(actorOf({ userId: 'did:web:a.example' })).toMatchObject({ kind: 'agent' });
    expect(actorOf({ userId: 'client-1' }).kind).toBe('machine');
    expect(actorOf({ userId: 'did:inite:1', platformRole: 'superadmin' }).kind).toBe('operator');
    // A demo token is never an operator, whatever else it carries.
    expect(actorOf({ userId: 'did:inite:1', platformRole: 'superadmin', demo: true }).kind).toBe(
      'demo',
    );
  });

  it('takes the request id, address and route from the request in flight', () => {
    const request = {
      method: 'put',
      route: { path: '/v1/admin/access/settings' },
      user: { userId: 'did:inite:op', platformRole: 'superadmin', email: 'op@example.com' },
    };
    const record = requestContext.run(
      { requestId: 'rid-1', ip: '198.51.100.7', userAgent: 'ua', request },
      () =>
        toSecurityEventRecord({
          event: 'setting.changed',
          key: 'ACCESS_POLICY_MODE',
          old: { mode: 'observe' },
          new: { mode: 'enforce', 'group:checkout': 'observe' },
        }),
    );

    expect(record).toMatchObject({
      event: 'setting.changed',
      outcome: 'success',
      actorKind: 'operator',
      actorUserId: 'did:inite:op',
      targetType: 'setting',
      targetId: 'ACCESS_POLICY_MODE',
      route: 'PUT /v1/admin/access/settings',
      ip: '198.51.100.7',
      ipNet: '198.51.100.0/24',
      requestId: 'rid-1',
      details: {
        old: { mode: 'observe' },
        new: { mode: 'enforce', 'group:checkout': 'observe' },
      },
    });
    expect(JSON.stringify(record)).not.toContain('op@example.com');
  });

  it('a reason that is not a code is `other`; a path that matched no route is not stored', () => {
    const record = toSecurityEventRecord({
      event: 'access.refused',
      reason: 'Free text with spaces',
      status: 403,
      request: { method: 'GET' },
    });
    expect(record.reason).toBe('other');
    expect(record.route).toBeNull();
  });

  it('every event has a class, and the volume ones are the refusals', () => {
    for (const name of SECURITY_EVENT_NAMES) expect(metaOf(name).class).toMatch(/change|volume/);
    expect(VOLUME_EVENT_NAMES.sort()).toEqual([
      'access.refused',
      'service_key.rejected',
      'webhook.signature_failed',
    ]);
  });
});

describe('refusal reasons', () => {
  it('reads the code a refusal carries, otherwise its status', () => {
    expect(refusalReason(demoRefusal(), 403)).toBe('demo_read_only');
    expect(refusalReason(new ForbiddenException(), 403)).toBe('forbidden');
    expect(refusalReason(new ForbiddenException('Forbidden resource'), 403)).toBe('role_required');
    expect(refusalReason(new UnauthorizedException('Invalid API key'), 401)).toBe(
      'unauthenticated',
    );
    expect(
      refusalReason(
        new ForbiddenException({ error: 'x', reason: 'audience_not_first_party' }),
        403,
      ),
    ).toBe('audience_not_first_party');
  });

  it('records only 401 and 403, and not a request already recorded', () => {
    const { committed, lines } = build();
    recordHttpRefusal(new Error('boom'));
    recordHttpRefusal({ statusCode: 413, message: 'too large' });
    expect(lines).toHaveLength(0);

    requestContext.run({ requestId: 'r', ip: '203.0.113.1' }, () => {
      emitSecurityEvent({ event: 'webhook.signature_failed', rail: 'stripe' });
      recordHttpRefusal(new ForbiddenException('Invalid webhook'));
    });
    expect(lines.map((line) => line.event)).toEqual(['webhook.signature_failed']);
    expect(lines[0].details).toEqual({ rail: 'stripe' });
    expect(committed().events).toHaveLength(1);
  });
});

describe('volume class: best effort', () => {
  it('writes the line and does not throw when the row cannot be stored', async () => {
    const { service, lines, committed } = build({ failInsert: true });
    const warn = jest.spyOn((service as any).logger, 'warn').mockImplementation();

    expect(() =>
      service.emit({ event: 'access.refused', reason: 'forbidden', status: 403 }),
    ).not.toThrow();
    await new Promise((resolve) => setImmediate(resolve));

    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ stream: 'security_event', event: 'access.refused' });
    expect(committed().events).toHaveLength(0);
    // One line, the first of the error's message: nothing of the row.
    expect(warn).toHaveBeenCalledWith('security event not stored [access.refused]: insert refused');
  });

  it('an event that cannot be built is dropped, not thrown', () => {
    build();
    expect(() => emitSecurityEvent(null as any)).not.toThrow();
  });
});

describe('change class: the row and the change are one unit', () => {
  it('commits both, and writes the line after', async () => {
    const { service, lines, committed } = build();

    const result = await service.withChange(
      { event: 'service_key.rotated', targetId: 'svc' },
      async (tx: any) => {
        tx.service.set('svc', 'new');
        expect(lines).toHaveLength(0);
        return 'done';
      },
    );

    expect(result).toBe('done');
    expect(committed().services.get('svc')).toBe('new');
    expect(committed().events).toHaveLength(1);
    expect(committed().events[0]).toMatchObject({
      event: 'service_key.rotated',
      targetType: 'service',
      targetId: 'svc',
    });
    expect(lines).toHaveLength(1);
  });

  it('a row that cannot be written fails the change: it does not run', async () => {
    const { service, lines, committed } = build({ failInsert: true });
    const change = jest.fn(async (tx: any) => tx.service.set('svc', 'new'));

    await expect(
      service.withChange({ event: 'service_key.rotated', targetId: 'svc' }, change),
    ).rejects.toThrow('insert refused');

    expect(change).not.toHaveBeenCalled();
    expect(committed().services.get('svc')).toBe('old');
    expect(lines).toHaveLength(0);
  });

  it('a change that fails leaves no row and no line', async () => {
    const { service, lines, committed } = build();

    await expect(
      service.withChange({ event: 'service_key.revealed', targetId: 'svc' }, async () => {
        throw new Error('not found');
      }),
    ).rejects.toThrow('not found');

    expect(committed().events).toHaveLength(0);
    expect(lines).toHaveLength(0);
  });

  it('an event built from the result is inserted in the same transaction', async () => {
    const { service, committed } = build();

    await service.withChange(
      (old: string) => ({ event: 'setting.changed', key: 'K', old, new: 'on' }),
      async () => 'off',
    );

    expect(committed().events[0].details).toEqual({ old: 'off', new: 'on' });
  });

  it('recordChange writes through the transaction it is given and throws when it cannot', async () => {
    const { service, lines } = build();
    const create = jest.fn();
    await service.recordChange({ event: 'service_key.revealed', targetId: 's' }, {
      securityEvent: { create },
    } as any);
    expect(create).toHaveBeenCalledTimes(1);
    expect(lines).toHaveLength(1);

    create.mockRejectedValueOnce(new Error('no'));
    await expect(
      service.recordChange({ event: 'service_key.revealed', targetId: 's' }, {
        securityEvent: { create },
      } as any),
    ).rejects.toThrow('no');
  });
});

describe('setting.changed', () => {
  const store = () => new AccessStore({ client: null } as any);

  it('the access policy mode is recorded old and new, and not set when it cannot be', async () => {
    const good = build();
    const kept = store();
    await new AccessSettingsService(kept, good.service).update(
      { mode: 'enforce', groups: { checkout: 'observe' } },
      ['checkout'],
    );
    expect(good.committed().events[0]).toMatchObject({
      event: 'setting.changed',
      targetId: 'ACCESS_POLICY_MODE',
      details: {
        old: { mode: 'observe' },
        new: { mode: 'enforce', 'group:checkout': 'observe' },
      },
    });
    expect(JSON.parse((await kept.get('access-policy:settings'))!).mode).toBe('enforce');

    const bad = build({ failInsert: true });
    const untouched = store();
    const settings = new AccessSettingsService(untouched, bad.service);
    await expect(settings.update({ mode: 'enforce' }, [])).rejects.toThrow('insert refused');
    expect(await untouched.get('access-policy:settings')).toBeNull();
    expect((await settings.current()).mode).toBe('observe');
  });

  it('a setting that cannot be stored leaves no row', async () => {
    const { service, committed } = build();
    const failing = { get: async () => null, set: jest.fn().mockRejectedValue(new Error('redis')) };
    await expect(
      new ProblemSettingsService(failing as any, service).update({ legacyMembers: 'off' }),
    ).rejects.toThrow('redis');
    expect(committed().events).toHaveLength(0);
  });

  it('PROBLEM_LEGACY_MEMBERS is recorded old and new', async () => {
    const { service, committed } = build();
    await new ProblemSettingsService(store(), service).update({ legacyMembers: 'off' });
    expect(committed().events[0]).toMatchObject({
      targetId: 'PROBLEM_LEGACY_MEMBERS',
      details: { old: 'on', new: 'off' },
    });
  });
});

describe('service key lookup', () => {
  it('returns what the table says and records only a key that is not accepted', async () => {
    const { lines } = build();
    const rowsByKey: Record<string, any> = {
      good: { id: '1', code: 'a', isActive: true },
      off: { id: '2', code: 'b', isActive: false },
    };
    const prisma = {
      service: { findUnique: async ({ where }: any) => rowsByKey[where.apiKey] ?? null },
    };

    expect(await findServiceByKey(prisma, 'good', 'service')).toBe(rowsByKey.good);
    expect(lines).toHaveLength(0);
    expect(await findServiceByKey(prisma, 'off', 'jwt-or-service')).toBe(rowsByKey.off);
    expect(await findServiceByKey(prisma, 'sk_nobody', 'optional-service')).toBeNull();

    expect(lines.map((line) => [line.reason, line.details.door, line.targetId])).toEqual([
      ['inactive_service', 'jwt-or-service', '2'],
      ['unknown_key', 'optional-service', null],
    ]);
    expect(JSON.stringify(lines)).not.toContain('sk_nobody');
  });
});

describe('request id', () => {
  const id = '0b0e7c1e-6f0a-4c59-9d3b-2a1f5e8c7d10';

  it('is taken from the header only when it is a UUID and the peer is internal', () => {
    expect(requestIdFor(id, '127.0.0.1')).toBe(id);
    expect(requestIdFor(id, '::ffff:10.0.3.4')).toBe(id);
    expect(requestIdFor(id, '172.18.0.5')).toBe(id);
    expect(requestIdFor(id, 'fd00::5')).toBe(id);
    expect(requestIdFor(id, '203.0.113.9')).not.toBe(id);
    expect(requestIdFor(id, undefined)).not.toBe(id);
    expect(requestIdFor('abc', '127.0.0.1')).toMatch(/^[0-9a-f-]{36}$/);
    expect(requestIdFor([id, id], '127.0.0.1')).not.toBe(id);
  });

  it('tells an internal peer from the socket address', () => {
    for (const ip of ['127.0.0.1', '10.1.2.3', '192.168.1.1', '172.31.0.1', '::1', 'fe80::1%eth0'])
      expect(isInternalPeer(ip)).toBe(true);
    for (const ip of ['8.8.8.8', '172.32.0.1', '2001:db8::1', '', 'nonsense'])
      expect(isInternalPeer(ip)).toBe(false);
  });

  it('is in the log line of a request, and absent outside one', () => {
    const logger = new RequestLogger();
    const format = (logger as any).formatContext.bind(logger);
    expect(format('Ctx')).not.toContain('req:');
    expect(requestContext.run({ requestId: id }, () => format('Ctx'))).toContain(`[req:${id}]`);
  });
});

describe('retention', () => {
  it('reads settings, and anything malformed is the default', () => {
    expect(parseSecurityEventsSettings(null)).toMatchObject({
      retentionDays: DEFAULT_RETENTION_DAYS,
      volumeRetentionDays: DEFAULT_VOLUME_RETENTION_DAYS,
    });
    expect(DEFAULT_RETENTION_DAYS).toBe(400);
    expect(DEFAULT_VOLUME_RETENTION_DAYS).toBe(90);
    expect(
      parseSecurityEventsSettings('{"retentionDays":0,"volumeRetentionDays":"7"}'),
    ).toMatchObject({ retentionDays: 400, volumeRetentionDays: 90 });
    expect(parseSecurityEventsSettings('not json').retentionDays).toBe(400);
    expect(
      parseSecurityEventsSettings('{"retentionDays":30,"volumeRetentionDays":7}'),
    ).toMatchObject({ retentionDays: 30, volumeRetentionDays: 7 });
  });

  it('a change of retention is itself a setting.changed, and bounds are enforced', async () => {
    const { service, committed } = build();
    const settings = new SecurityEventsSettingsService(
      new AccessStore({ client: null } as any),
      service,
    );
    jest.spyOn((settings as any).logger, 'warn').mockImplementation();

    await expect(settings.update({ retentionDays: 0 })).rejects.toThrow('whole number of days');
    await expect(settings.update({ volumeRetentionDays: 1.5 })).rejects.toThrow();
    expect(committed().events).toHaveLength(0);

    const next = await settings.update({ volumeRetentionDays: 30 });
    expect(next).toMatchObject({ retentionDays: 400, volumeRetentionDays: 30 });
    expect(committed().events[0]).toMatchObject({
      event: 'setting.changed',
      targetId: 'SECURITY_EVENTS_RETENTION',
      details: {
        old: { retentionDays: 400, volumeRetentionDays: 90 },
        new: { retentionDays: 400, volumeRetentionDays: 30 },
      },
    });
    expect((await settings.current()).volumeRetentionDays).toBe(30);
  });

  it('prunes each class at its own cutoff, and nothing when the settings cannot be read', async () => {
    const prune = jest.fn(async () => ({ change: 1, volume: 2 }));
    const now = new Date('2027-01-01T00:00:00Z');
    const job = new SecurityEventsRetention(
      { prune } as any,
      { current: async () => ({ retentionDays: 400, volumeRetentionDays: 90 }) } as any,
    );
    jest.spyOn((job as any).logger, 'log').mockImplementation();
    expect(await job.run(now)).toEqual({ change: 1, volume: 2 });
    expect(prune).toHaveBeenCalledWith({
      change: new Date('2025-11-27T00:00:00Z'),
      volume: new Date('2026-10-03T00:00:00Z'),
    });

    const blind = new SecurityEventsRetention(
      { prune } as any,
      { current: async () => Promise.reject(new Error('redis down')) } as any,
    );
    jest.spyOn((blind as any).logger, 'warn').mockImplementation();
    prune.mockClear();
    expect(await blind.run(now)).toBeNull();
    expect(prune).not.toHaveBeenCalled();
  });
});

describe('the read side', () => {
  it('builds the filter from what was asked', () => {
    expect(whereOf({})).toEqual({});
    const since = new Date('2026-12-01T00:00:00Z');
    expect(
      whereOf({
        event: 'access.refused',
        actor: 'u1',
        client: 'c1',
        route: 'POST /v1',
        since,
        cursor: '90',
      }),
    ).toEqual({
      AND: [
        { event: 'access.refused' },
        { OR: [{ actorUserId: 'u1' }, { actorAgentId: 'u1' }, { onBehalfOfUserId: 'u1' }] },
        { OR: [{ clientId: 'c1' }, { actorClientId: 'c1' }] },
        { route: { startsWith: 'POST /v1' } },
        { ts: { gte: since } },
        { id: { lt: 90n } },
      ],
    });
  });

  it('pages by id, newest first, with the cursor of the next page', async () => {
    const all = [5n, 4n, 3n, 2n, 1n].map((id) => ({ id, event: 'admin.action' }));
    const findMany = jest.fn(async ({ where, take }: any) =>
      all.filter((row) => !where.AND || row.id < where.AND[0].id.lt).slice(0, take),
    );
    const store = new SecurityEventsStore({ securityEvent: { findMany } } as any);

    const first = await store.list({ limit: 2 });
    expect(first.rows.map((row) => row.id)).toEqual(['5', '4']);
    expect(first.nextCursor).toBe('4');
    const second = await store.list({ limit: 2, cursor: first.nextCursor! });
    expect(second.rows.map((row) => row.id)).toEqual(['3', '2']);
    const last = await store.list({ limit: 2, cursor: second.nextCursor! });
    expect(last.rows.map((row) => row.id)).toEqual(['1']);
    expect(last.nextCursor).toBeNull();
    expect(findMany.mock.calls[0][0]).toMatchObject({ orderBy: { id: 'desc' }, take: 3 });
  });

  it('a row keeps its type', () => {
    const record: SecurityEventRecord = toSecurityEventRecord({
      event: 'admin.action',
      route: 'POST /v1/admin/services',
    });
    expect(record.outcome).toBe('success');
  });
});

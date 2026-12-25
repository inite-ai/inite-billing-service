import { randomUUID } from 'crypto';
import { NotFoundException } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { AdminCatalogService } from '../src/admin/services/admin-catalog.service';
import { resetSecurityEventSinks, connectSecurityEventSinks } from '../src/security-events/emit';
import { SecurityEventsService } from '../src/security-events/security-events.service';
import { SecurityEventsStore } from '../src/security-events/security-events.store';

/**
 * The `security_events` table and the change class, against the real
 * database (the migration is what created the table this runs on).
 *
 * A change-class event and its change commit together or not at all: a key
 * is not replaced when its `service_key.rotated` row cannot be written, and
 * no row is left when the change fails.
 */
const URL =
  process.env.TEST_DATABASE_URL ||
  'postgresql://postgres:postgres@localhost:5433/inite_billing_test?schema=billing';

describe('security events (integration)', () => {
  const prisma = new PrismaClient({ datasources: { db: { url: URL } } });
  const store = new SecurityEventsStore(prisma as any);
  const events = new SecurityEventsService(prisma as any, store);
  const catalog = new AdminCatalogService(prisma as any, events);
  const lines: any[] = [];
  let serviceId: string;
  let apiKey: string;

  const rowsFor = (targetId: string) =>
    prisma.securityEvent.findMany({ where: { targetId }, orderBy: { id: 'asc' } });

  beforeAll(async () => {
    apiKey = `sk_test_${randomUUID()}`;
    serviceId = (
      await prisma.service.create({
        data: { code: `sev-${randomUUID().slice(0, 8)}`, name: 'Security events', apiKey },
      })
    ).id;
  });

  beforeEach(() => {
    lines.length = 0;
    connectSecurityEventSinks({ write: (line) => lines.push(JSON.parse(line)) });
  });

  afterAll(async () => {
    resetSecurityEventSinks();
    await prisma.securityEvent.deleteMany({
      where: { OR: [{ targetId: serviceId }, { route: { startsWith: 'TEST ' } }] },
    });
    await prisma.service.delete({ where: { id: serviceId } });
    await prisma.$disconnect();
  });

  it('replacing a key writes the row in the same transaction', async () => {
    const replaced = await catalog.regenerateServiceApiKey(serviceId);

    expect(replaced.apiKey).not.toBe(apiKey);
    apiKey = replaced.apiKey;
    const rows = await rowsFor(serviceId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      event: 'service_key.rotated',
      outcome: 'success',
      targetType: 'service',
      targetId: serviceId,
      actorKind: 'anonymous',
    });
    expect(rows[0].ts).toBeInstanceOf(Date);
    expect(
      JSON.stringify(rows[0], (_, v) => (typeof v === 'bigint' ? String(v) : v)),
    ).not.toContain(apiKey);
    expect(lines).toHaveLength(1);
  });

  it('revealing a key writes a row and returns the key', async () => {
    expect(await catalog.revealServiceApiKey(serviceId)).toEqual({ apiKey });

    const rows = await rowsFor(serviceId);
    expect(rows.map((row) => row.event)).toEqual(['service_key.rotated', 'service_key.revealed']);
  });

  it('a row that cannot be written leaves the key as it was and reveals nothing', async () => {
    const broken = new SecurityEventsStore(prisma as any);
    jest.spyOn(broken, 'insert').mockRejectedValue(new Error('security_events is not writable'));
    const failing = new AdminCatalogService(
      prisma as any,
      new SecurityEventsService(prisma as any, broken),
    );
    connectSecurityEventSinks({ write: (line) => lines.push(JSON.parse(line)) });

    await expect(failing.regenerateServiceApiKey(serviceId)).rejects.toThrow('not writable');
    await expect(failing.revealServiceApiKey(serviceId)).rejects.toThrow('not writable');

    expect((await prisma.service.findUnique({ where: { id: serviceId } }))!.apiKey).toBe(apiKey);
    expect(await rowsFor(serviceId)).toHaveLength(2);
    expect(lines).toHaveLength(0);
  });

  it('a row written before the change fails is rolled back with it', async () => {
    const before = await prisma.securityEvent.count({ where: { targetId: serviceId } });

    await expect(
      events.withChange({ event: 'service_key.rotated', targetId: serviceId }, async (tx) => {
        await tx.service.update({
          where: { id: serviceId },
          data: { apiKey: `sk_${randomUUID()}` },
        });
        throw new Error('the change failed after its write');
      }),
    ).rejects.toThrow('the change failed');

    expect(await prisma.securityEvent.count({ where: { targetId: serviceId } })).toBe(before);
    expect((await prisma.service.findUnique({ where: { id: serviceId } }))!.apiKey).toBe(apiKey);
    expect(lines).toHaveLength(0);
  });

  it('a service that does not exist leaves no row', async () => {
    const nobody = randomUUID();
    await expect(catalog.revealServiceApiKey(nobody)).rejects.toBeInstanceOf(NotFoundException);
    expect(await rowsFor(nobody)).toHaveLength(0);
  });

  it('lists by filter with a cursor, and prunes each class at its own cutoff', async () => {
    const route = `TEST /${randomUUID()}`;
    const base = {
      outcome: 'refused' as const,
      reason: 'forbidden',
      actorKind: 'person' as const,
      actorUserId: 'did:inite:lister',
      actorClientId: null,
      actorAgentId: null,
      onBehalfOfUserId: null,
      targetType: null,
      targetId: null,
      clientId: 'client-x',
      audience: null,
      route,
      ip: '203.0.113.9',
      ipNet: '203.0.113.0/24',
      uaHash: null,
      requestId: randomUUID(),
      details: { status: 403 },
    };
    for (let i = 0; i < 3; i += 1) await store.insert({ ...base, event: 'access.refused' });
    await store.insert({ ...base, event: 'admin.action', outcome: 'success', details: null });

    const first = await store.list({ route, limit: 3 });
    expect(first.rows).toHaveLength(3);
    expect(first.rows[0].event).toBe('admin.action');
    expect(first.nextCursor).toBe(first.rows[2].id);
    const second = await store.list({ route, limit: 3, cursor: first.nextCursor! });
    expect(second.rows).toHaveLength(1);
    expect(second.nextCursor).toBeNull();
    expect(
      (await store.list({ route, event: 'access.refused', actor: 'did:inite:lister' })).rows,
    ).toHaveLength(3);
    expect((await store.list({ route, client: 'nobody' })).rows).toHaveLength(0);
    expect((await store.list({ route, since: new Date(Date.now() + 60_000) })).rows).toHaveLength(
      0,
    );

    // Age this test's rows: 100 days is past the volume class, not the change class.
    await prisma.securityEvent.updateMany({
      where: { route },
      data: { ts: new Date(Date.now() - 100 * 86_400_000) },
    });
    const day = 86_400_000;
    await store.prune({
      change: new Date(Date.now() - 400 * day),
      volume: new Date(Date.now() - 90 * day),
    });
    const left = await store.list({ route });
    expect(left.rows.map((row) => row.event)).toEqual(['admin.action']);
  });
});

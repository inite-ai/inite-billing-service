import { CreditsService } from '../src/credits/credits.service';
import { McpCaller, McpToolsService } from '../src/mcp/mcp-tools.service';
import { PreparedCharges, chargeHash, listHash } from '../src/mcp/prepared-charges';
import { fakeLedger } from './support/fake-ledger';

/**
 * A list of charges is tried, then made by its hash: all of them or none, and
 * only on the balances it was tried on.
 *
 * The ledger here is in memory with transactions that really roll back, under
 * the real CreditsService, so what these tests see undone was undone by a
 * rollback and not by a mock that never wrote.
 */
describe('prepared charges', () => {
  const service: McpCaller = { userId: 'svc', isService: true, serviceId: undefined, roles: [] };
  const person: McpCaller = { userId: 'user-1', isService: false, roles: [] };

  const build = (enabled = true) => {
    const ledger = fakeLedger([
      { userId: 'alice', balance: 100 },
      { userId: 'bob', balance: 30 },
    ]);
    const credits = new CreditsService(
      ledger.prisma as any,
      { emit: jest.fn() } as any,
      { emit: jest.fn() } as any,
    );
    const prepared = new PreparedCharges(credits, {
      get: () => (enabled ? 'true' : 'false'),
    } as any);
    const tools = new McpToolsService(
      credits as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      prepared,
    );
    const call = async (name: string, args: any, caller = service) => {
      const r: any = await tools.call(name, args, caller);
      return r.isError ? { error: r.content[0].text } : r.structuredContent;
    };
    return { ledger, prepared, tools, call };
  };
  const list = [
    { user_id: 'alice', amount: 60, description: 'report' },
    { user_id: 'bob', amount: 20 },
    { user_id: 'alice', amount: 30 },
  ];

  it('tries the list for real and leaves nothing charged', async () => {
    const { ledger, call } = build();

    const tried = await call('prepare_charges', { charges: list });

    expect(tried.committable).toBe(true);
    expect(tried.total_credits).toBe(110);
    // The third charge saw the first: 100 - 60 - 30.
    expect(tried.charges.map((c: any) => c.simulated.remaining_balance)).toEqual([40, 10, 10]);
    expect([ledger.balanceOf('alice'), ledger.balanceOf('bob')]).toEqual([100, 30]);
    expect(ledger.usages()).toEqual([]);
    expect(ledger.transactions).toEqual(['rollback']);
  });

  it('hashes each charge over its terms and the list over the charges', async () => {
    const { call } = build();

    const tried = await call('prepare_charges', { charges: list });

    expect(tried.charges[0].terms).toMatchObject({
      tool: 'consume_credits',
      amount: '60',
      currency: 'ai.inite/credit',
      payee: 'platform',
    });
    expect(Object.values(tried.charges[0].terms).every((v) => typeof v === 'string')).toBe(true);
    expect(tried.charges[0].hash).toBe(chargeHash(tried.charges[0].terms));
    expect(tried.hash).toBe(listHash(tried.charges.map((c: any) => c.hash)));
    expect(tried.hash).toMatch(/^[0-9a-f]{64}$/);
    // Both charges of one customer rest on the same balance as it stood before the list.
    expect(tried.charges[2].terms.basis).toBe(tried.charges[0].terms.basis);
  });

  it('gives no hash to a list with a charge that would fail', async () => {
    const { ledger, call } = build();

    const tried = await call('prepare_charges', {
      charges: [...list, { user_id: 'bob', amount: 11 }],
    });

    expect(tried.committable).toBe(false);
    expect(tried.hash).toBeUndefined();
    expect(tried.would_fail).toEqual([3]);
    expect(tried.charges[3].simulated).toMatchObject({
      success: false,
      error: 'Insufficient credits',
      remaining_balance: 10,
    });
    expect(ledger.balanceOf('bob')).toBe(30);
  });

  it('commits every charge in one transaction, each under its own key', async () => {
    const { ledger, call } = build();
    const { hash } = await call('prepare_charges', { charges: list });

    const done = await call('commit_charges', { charges: list, hash });

    expect(done).toMatchObject({ committed: true, replayed: false, hash });
    expect(done.charges.map((c: any) => c.remaining_balance)).toEqual([40, 10, 10]);
    expect([ledger.balanceOf('alice'), ledger.balanceOf('bob')]).toEqual([10, 10]);
    expect(ledger.usages().map((u) => u.idempotencyKey)).toEqual(
      [0, 1, 2].map((i) => `prepared:${hash}:${i}`),
    );
    expect(ledger.transactions).toEqual(['rollback', 'commit']);
  });

  it('charges nothing when the same list is committed again', async () => {
    const { ledger, call } = build();
    const { hash } = await call('prepare_charges', { charges: list });
    await call('commit_charges', { charges: list, hash });

    const again = await call('commit_charges', { charges: list, hash });

    expect(again).toMatchObject({ committed: true, replayed: true, hash });
    expect([ledger.balanceOf('alice'), ledger.balanceOf('bob')]).toEqual([10, 10]);
    expect(ledger.usages()).toHaveLength(3);
  });

  it('refuses the list as stale when a balance moved after it was tried, even upwards', async () => {
    const { ledger, call } = build();
    const { hash } = await call('prepare_charges', { charges: list });
    ledger.move('bob', +5);

    const done = await call('commit_charges', { charges: list, hash });

    expect(done).toMatchObject({ committed: false, reason: 'stale' });
    expect([ledger.balanceOf('alice'), ledger.balanceOf('bob')]).toEqual([100, 35]);
    expect(ledger.usages()).toEqual([]);
  });

  it('refuses charges that are not the ones the hash names', async () => {
    const { ledger, call } = build();
    const { hash } = await call('prepare_charges', { charges: list });

    for (const other of [
      [{ ...list[0], amount: 61 }, list[1], list[2]],
      [{ ...list[0], user_id: 'bob' }, list[1], list[2]],
      [list[1], list[0], list[2]],
      list.slice(0, 2),
    ]) {
      expect(await call('commit_charges', { charges: other, hash })).toMatchObject({
        committed: false,
        reason: 'stale',
      });
    }
    expect([ledger.balanceOf('alice'), ledger.balanceOf('bob')]).toEqual([100, 30]);
  });

  it('undoes the charges before one that fails', async () => {
    const { ledger, prepared } = build();
    const { hash } = (await prepared.prepare(list, undefined)) as any;
    // The balance is as it was tried on, and still the second charge is refused at the last moment.
    const credits = (prepared as any).credits as CreditsService;
    const real = credits.together.bind(credits);
    jest.spyOn(credits, 'together').mockImplementation((accounts: any, work: any, options: any) =>
      real(
        accounts,
        (ctx: any) =>
          work({
            ...ctx,
            charge: async (data: any) =>
              data.userId === 'bob'
                ? { success: false, remainingBalance: 30, error: 'Quota exceeded' }
                : ctx.charge(data),
          }),
        options,
      ),
    );

    const done: any = await prepared.commit(list, hash, undefined);

    expect(done).toMatchObject({
      committed: false,
      reason: 'failed',
      failed: { index: 1, error: 'Quota exceeded' },
    });
    expect(ledger.balanceOf('alice')).toBe(100);
    expect(ledger.usages()).toEqual([]);
    expect(ledger.transactions.at(-1)).toBe('rollback');
  });

  it('charges a metered feature by the registry, and warns about a soft cap only when the charge is real', async () => {
    const ledger = fakeLedger([{ userId: 'alice', balance: 100 }]);
    const metering = {
      resolveFeature: jest.fn().mockResolvedValue({ id: 'f-1', code: 'ocr.page', name: 'OCR' }),
      computeCredits: jest.fn((_f: any, units: number) => units * 2),
      evaluateQuotas: jest
        .fn()
        .mockResolvedValue({ hardCapHit: null, softCapCrossed: [{ window: 'day' }] }),
      emitSoftCapWarnings: jest.fn(),
    };
    const credits = new CreditsService(
      ledger.prisma as any,
      metering as any,
      { emit: jest.fn() } as any,
    );
    const prepared = new PreparedCharges(credits, { get: () => 'true' } as any);
    const metered = [{ user_id: 'alice', feature_code: 'ocr.page', units: 10 }];

    const tried: any = await prepared.prepare(metered, undefined);
    expect(tried.charges[0].simulated).toMatchObject({
      success: true,
      credits: 20,
      remaining_balance: 80,
    });
    expect(tried.charges[0].terms.amount).toBe('20');
    expect(metering.emitSoftCapWarnings).not.toHaveBeenCalled();

    const done: any = await prepared.commit(metered, tried.hash, undefined);
    expect(done.committed).toBe(true);
    expect(ledger.usages()[0]).toMatchObject({
      amount: -20,
      featureCode: 'ocr.page',
      units: 10,
      type: 'consume',
    });
    expect(metering.emitSoftCapWarnings).toHaveBeenCalledTimes(1);
  });

  it('locks the balances in one order whatever order the charges come in', async () => {
    const a = build();
    const b = build();

    await a.call('prepare_charges', { charges: [list[1], list[0]] });
    await b.call('prepare_charges', { charges: [list[0], list[1]] });

    expect(a.ledger.locks.slice(0, 2)).toEqual(['alice', 'bob']);
    expect(b.ledger.locks.slice(0, 2)).toEqual(['alice', 'bob']);
  });

  it('is for service keys, and is not there at all with the flag off', async () => {
    const on = build();
    expect(on.tools.listFor(service).map((t) => t.name)).toEqual(
      expect.arrayContaining(['prepare_charges', 'commit_charges']),
    );
    expect(on.tools.listFor(person).map((t) => t.name)).not.toEqual(
      expect.arrayContaining(['prepare_charges']),
    );
    expect(
      await on.call('commit_charges', { charges: list, hash: 'a'.repeat(64) }, person),
    ).toEqual({ error: 'No such tool: commit_charges' });

    const off = build(false);
    expect(off.tools.listFor(service).map((t) => t.name)).not.toEqual(
      expect.arrayContaining(['prepare_charges', 'commit_charges']),
    );
    expect(await off.call('prepare_charges', { charges: list })).toEqual({
      error: 'No such tool: prepare_charges',
    });
    expect(off.ledger.transactions).toEqual([]);
  });

  it('rejects a list it cannot read before touching the ledger', async () => {
    const { ledger, call } = build();

    expect((await call('prepare_charges', { charges: [] })).error).toMatch(/non-empty/);
    expect((await call('prepare_charges', { charges: [{ user_id: 'alice' }] })).error).toMatch(
      /either amount or feature_code/,
    );
    expect(
      (await call('prepare_charges', { charges: [{ user_id: 'alice', amount: 1.5 }] })).error,
    ).toMatch(/whole number/);
    expect(
      (await call('prepare_charges', { charges: Array.from({ length: 51 }, () => list[0]) })).error,
    ).toMatch(/At most 50/);
    expect((await call('commit_charges', { charges: list, hash: 'nope' })).error).toMatch(/64 hex/);
    expect(ledger.transactions).toEqual([]);
  });
});

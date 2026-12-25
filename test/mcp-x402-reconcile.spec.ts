import { Settlements } from '../src/adapters/crypto/x402/settlements';

/**
 * A claim on an x402 payment for a tool call can be left half-done: the
 * process died, the RPC did not answer, the transaction was slow. The sweep
 * brings each to what the chain says, and sends nothing itself.
 */
describe('x402 call payments left unfinished', () => {
  const HOUR = 3600_000;
  const now = new Date('2026-12-03T12:00:00Z');
  const row = (over: any) => ({
    id: over.id,
    mcpServerId: 'srv-1',
    payer: '0x2222222222222222222222222222222222222222',
    nonce: `0x${'ab'.repeat(32)}`,
    valueRaw: '20000',
    settledRaw: null,
    txHash: null,
    status: 'claimed',
    validBefore: new Date(now.getTime() + HOUR),
    updatedAt: new Date(now.getTime() - HOUR),
    ...over,
  });

  const build = (
    rows: any[],
    chain: { spent?: boolean; receipt?: 'success' | 'reverted' | null },
  ) => {
    const matches = (r: any, where: any) =>
      r.id === where.id && (where.status === undefined || r.status === where.status);
    const prisma: any = {
      x402Payment: {
        findMany: jest.fn(async () => [...rows]),
        update: jest.fn(async ({ where, data }: any) =>
          Object.assign(
            rows.find((r) => r.id === where.id)!,
            data,
          ),
        ),
        updateMany: jest.fn(async ({ where, data }: any) => {
          const hit = rows.filter((r) => matches(r, where));
          hit.forEach((r) => Object.assign(r, data));
          return { count: hit.length };
        }),
        deleteMany: jest.fn(async ({ where }: any) => {
          const i = rows.findIndex((r) => matches(r, where));
          if (i < 0) return { count: 0 };
          rows.splice(i, 1);
          return { count: 1 };
        }),
      },
    };
    const relayer: any = {
      exactUsed: jest.fn(async () => chain.spent === true),
      uptoUsed: jest.fn(async () => false),
      receipt: jest.fn(async () =>
        chain.receipt ? { status: chain.receipt, gasUsed: 70_000n, effectiveGasPrice: 10n } : null,
      ),
    };
    return { settlements: new Settlements(prisma), prisma, relayer, rows };
  };

  it('asks only for claims of tool calls that have sat long enough', async () => {
    const { settlements, prisma, relayer } = build([], {});
    await settlements.reconcileCalls(relayer, 120_000, now);
    const where = prisma.x402Payment.findMany.mock.calls[0][0].where;
    expect(where.mcpServerId).toEqual({ not: null });
    expect(where.status.in).toEqual(['claimed', 'sending', 'submitted', 'failed']);
    expect(where.updatedAt.lt).toEqual(new Date(now.getTime() - 120_000));
  });

  it('drops a claim nothing was sent for, so its key is free again', async () => {
    const { settlements, relayer, rows } = build([row({ id: 'a' })], { spent: false });
    expect(await settlements.reconcileCalls(relayer, 120_000, now)).toBe(1);
    expect(rows).toHaveLength(0);
  });

  it('records as paid a claim whose payment reached the chain after all', async () => {
    const { settlements, relayer, rows } = build(
      [row({ id: 'a' }), row({ id: 'b', status: 'failed' })],
      { spent: true },
    );
    expect(await settlements.reconcileCalls(relayer, 120_000, now)).toBe(2);
    expect(rows.map((r) => [r.status, r.settledRaw])).toEqual([
      ['mined', '20000'],
      ['mined', '20000'],
    ]);
  });

  it('keeps a failed claim whose payment may still land', async () => {
    const { settlements, relayer, rows } = build([row({ id: 'a', status: 'failed' })], {
      spent: false,
    });
    expect(await settlements.reconcileCalls(relayer, 120_000, now)).toBe(0);
    expect(rows[0].status).toBe('failed');
  });

  it('finishes a sent transaction by its receipt', async () => {
    const sent = { status: 'submitted', txHash: `0x${'cd'.repeat(32)}`, settledRaw: '10000' };
    const mined = build([row({ id: 'a', ...sent })], { receipt: 'success' });
    await mined.settlements.reconcileCalls(mined.relayer, 120_000, now);
    expect(mined.rows[0].status).toBe('mined');

    const reverted = build([row({ id: 'a', ...sent })], { receipt: 'reverted' });
    await reverted.settlements.reconcileCalls(reverted.relayer, 120_000, now);
    expect(reverted.rows[0].status).toBe('reverted');
  });

  it('gives up on a sent transaction only once its authorization has lapsed', async () => {
    const sent = { status: 'submitted', txHash: `0x${'cd'.repeat(32)}` };
    const alive = build([row({ id: 'a', ...sent })], { receipt: null });
    await alive.settlements.reconcileCalls(alive.relayer, 120_000, now);
    expect(alive.rows[0].status).toBe('submitted');

    const lapsed = build([row({ id: 'a', ...sent, validBefore: new Date(now.getTime() - 1000) })], {
      receipt: null,
    });
    await lapsed.settlements.reconcileCalls(lapsed.relayer, 120_000, now);
    expect(lapsed.rows[0].status).toBe('failed');
  });

  it('leaves a claim alone when the chain does not answer', async () => {
    const { settlements, relayer, rows } = build([row({ id: 'a' })], {});
    relayer.exactUsed.mockRejectedValue(new Error('rpc down'));
    expect(await settlements.reconcileCalls(relayer, 120_000, now)).toBe(0);
    expect(rows).toHaveLength(1);
  });
});

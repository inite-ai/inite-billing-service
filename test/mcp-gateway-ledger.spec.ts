import { Ledger } from '../src/mcp/proxy/ledger';

/**
 * What the gateway makes of the ledger's answers. A key that paid for another
 * call must end as a replay does (denied before the work, or the answer
 * withheld after it), never as an unpaid call whose answer is delivered.
 */
describe('MCP gateway ledger', () => {
  const server = { id: 'srv-1', serviceId: 'svc-1', slug: 's', name: 'S' };
  const caller: any = { userId: 'user-1' };
  const earlier = { metadata: { callDigest: 'other' }, createdAt: new Date(), amount: 3 };
  const build = (result: any) => {
    const credits: any = { consume: jest.fn().mockResolvedValue(result) };
    const logger: any = { warn: jest.fn(), log: jest.fn() };
    return {
      credits,
      logger,
      ledger: new Ledger(credits, { basis: () => 'fixed' } as any, logger),
    };
  };
  const conflict = {
    success: false,
    remainingBalance: 40,
    error: 'This idempotency key was already used for a different charge',
    conflict: true,
    earlier,
  };

  it('treats a hold under a key that paid for another call as a key already used', async () => {
    const { ledger } = build(conflict);
    expect(await ledger.hold(server, caller, 'mcp:srv-1:k', 5, 'digest')).toEqual({
      ok: true,
      credits: 0,
      replayed: true,
      earlier,
    });
  });

  it('withholds, not delivers unpaid, when the charge finds the key paid for another call', async () => {
    const { ledger, logger } = build(conflict);
    expect(await ledger.charge(server, caller, 5, 'mcp:srv-1:k', 'digest')).toEqual({
      ok: true,
      credits: 0,
      replayed: true,
      earlier,
    });
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('still reports a hold the balance cannot cover, and one in progress', async () => {
    const short = build({ success: false, remainingBalance: 1, error: 'Insufficient credits' });
    expect(await short.ledger.hold(server, caller, 'k', 5)).toEqual({
      ok: false,
      reason: 'Insufficient credits',
      pending: false,
      balance: 1,
    });
    const open = build({ success: false, remainingBalance: 9, error: 'busy', pending: true });
    expect(await open.ledger.hold(server, caller, 'k', 5)).toMatchObject({
      ok: false,
      pending: true,
    });
  });
});

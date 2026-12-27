import { CHAIN_SLACK_MS } from '../src/wallet/agent-payment-reservations';
import { ReportRow, chainReport, verdict } from '../src/wallet/agent-payment-chain-report';

/** The read-only report of agent payments against the chain: what it calls each row, and what it adds up. */
describe('agent payments chain report', () => {
  const now = new Date('2026-12-26T12:00:00Z');
  const row = (status: string, over: Partial<ReportRow> = {}): ReportRow => ({
    ledger: 'wallet_agent_payments',
    id: `p-${status}-${over.nonce ?? ''}`,
    status,
    nonce: '0xaa',
    payer: '0x1111111111111111111111111111111111111111',
    payTo: '0x5555555555555555555555555555555555555555',
    valueRaw: '1000000',
    validBefore: new Date(now.getTime() - CHAIN_SLACK_MS - 60_000),
    createdAt: new Date(now.getTime() - 3_600_000),
    txHash: null,
    ...over,
  });
  const chain = (used: boolean) => ({ used, at: now });
  const inside = { validBefore: new Date(now.getTime() - 30_000) };

  it('names each row by what the chain says of its nonce and its window', () => {
    expect(verdict(row('paid'), chain(true))).toBe('agrees');
    expect(verdict(row('paid'), chain(false))).toBe('paid_not_on_chain');
    expect(verdict(row('paid', inside), chain(false))).toBe('open');
    expect(verdict(row('expired'), chain(false))).toBe('agrees');
    expect(verdict(row('expired'), chain(true))).toBe('expired_but_spent');
    expect(verdict(row('signing'), chain(true))).toBe('unsettled_spent');
    expect(verdict(row('refused'), chain(false))).toBe('unsettled_lapsed');
    expect(verdict(row('refused', inside), chain(false))).toBe('open');
    expect(verdict(row('failed'), chain(false))).toBe('agrees');
    expect(verdict(row('prepared'), chain(true))).toBe('expired_but_spent');
    expect(verdict(row('paid'), null)).toBe('unread');
  });

  it('counts by ledger, status and verdict, adds up the amounts, and lists only the disagreements', async () => {
    const spent = new Set(['0x01', '0x03', '0x04']);
    const rows = [
      row('paid', { nonce: '0x01' }),
      row('paid', { nonce: '0x02', valueRaw: '2500000' }),
      row('expired', { nonce: '0x03', ledger: 'wallet_payments' }),
      row('signing', { nonce: '0x04' }),
      row('refused', { nonce: '0x05' }),
      row('paid', { nonce: '0x06' }),
    ];

    const report = await chainReport(rows, async (r) => {
      if (r.nonce === '0x06') throw new Error('rpc down');
      return chain(spent.has(r.nonce));
    });

    expect(report).toMatchObject({
      rows: 6,
      counts: {
        'wallet_agent_payments.paid.agrees': 1,
        'wallet_agent_payments.paid.paid_not_on_chain': 1,
        'wallet_payments.expired.expired_but_spent': 1,
        'wallet_agent_payments.signing.unsettled_spent': 1,
        'wallet_agent_payments.refused.unsettled_lapsed': 1,
        'wallet_agent_payments.paid.unread': 1,
      },
      paidRaw: '4500000',
      paidNotOnChainRaw: '2500000',
      spentNotRecordedRaw: '2000000',
      unsettled: 2,
      unread: 1,
    });
    expect(report.mismatches.map((m) => [m.nonce, m.verdict])).toEqual([
      ['0x02', 'paid_not_on_chain'],
      ['0x03', 'expired_but_spent'],
    ]);
    expect(report.mismatches[0]).not.toHaveProperty('createdAt');
  });
});

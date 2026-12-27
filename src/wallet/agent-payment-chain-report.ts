import { CHAIN_SLACK_MS } from './agent-payment-reservations';

/**
 * The ledgers of agent payments against the chain, as counts and a list of
 * the rows that disagree. It reads and reports; `AgentPaymentChainCheck` is
 * what changes rows, a batch a minute. This is for a person who wants the
 * whole picture at once (scripts/agent-payments-chain-report.ts).
 */
export type Verdict =
  /** The row and the chain say the same. */
  | 'agrees'
  /** `paid` here; the nonce is unused and its window is over. */
  | 'paid_not_on_chain'
  /** `expired` here; the nonce is spent. */
  | 'expired_but_spent'
  /** No end here though the window is over; the chain has one. */
  | 'unsettled_spent'
  | 'unsettled_lapsed'
  /** The window, by the chain's clock and the margin, is not over: nothing to compare yet. */
  | 'open'
  /** The chain did not answer for this row. */
  | 'unread';

export interface ReportRow {
  ledger: 'wallet_agent_payments' | 'wallet_payments';
  id: string;
  status: string;
  nonce: string;
  payer: string;
  payTo: string;
  valueRaw: string;
  validBefore: Date;
  createdAt: Date;
  txHash: string | null;
}

export function verdict(row: ReportRow, state: { used: boolean; at: Date } | null): Verdict {
  if (!state) return 'unread';
  const over = state.at.getTime() > row.validBefore.getTime() + CHAIN_SLACK_MS;
  switch (row.status) {
    case 'paid':
      return state.used ? 'agrees' : over ? 'paid_not_on_chain' : 'open';
    case 'expired':
      return state.used ? 'expired_but_spent' : 'agrees';
    case 'signing':
    case 'refused':
      return state.used ? 'unsettled_spent' : over ? 'unsettled_lapsed' : 'open';
    default:
      // prepared, failed: never signed, or the signer refused. A spent nonce there is a finding.
      return state.used ? 'expired_but_spent' : 'agrees';
  }
}

const MISMATCH: Verdict[] = ['paid_not_on_chain', 'expired_but_spent'];

export interface ChainReport {
  generatedAt: string;
  rows: number;
  /** Rows by ledger, recorded status and verdict. */
  counts: Record<string, number>;
  /** USDC base units recorded as paid, and of those what the chain does not show. */
  paidRaw: string;
  paidNotOnChainRaw: string;
  /** Spent on chain and not recorded as paid: expired, or left without an end. */
  spentNotRecordedRaw: string;
  mismatches: Array<Omit<ReportRow, 'validBefore' | 'createdAt'> & { verdict: Verdict }>;
  /** Rows the sweeper will settle by itself; listed as counts only. */
  unsettled: number;
  unread: number;
}

export async function chainReport(
  rows: AsyncIterable<ReportRow> | Iterable<ReportRow>,
  nonceState: (row: ReportRow) => Promise<{ used: boolean; at: Date } | null>,
): Promise<ChainReport> {
  const report: ChainReport = {
    generatedAt: new Date().toISOString(),
    rows: 0,
    counts: {},
    paidRaw: '0',
    paidNotOnChainRaw: '0',
    spentNotRecordedRaw: '0',
    mismatches: [],
    unsettled: 0,
    unread: 0,
  };
  const sums = { paid: 0n, missing: 0n, unrecorded: 0n };
  for await (const row of rows) {
    const found = verdict(row, await nonceState(row).catch(() => null));
    report.rows++;
    const key = `${row.ledger}.${row.status}.${found}`;
    report.counts[key] = (report.counts[key] ?? 0) + 1;
    const value = BigInt(row.valueRaw);
    if (row.status === 'paid') sums.paid += value;
    if (found === 'paid_not_on_chain') sums.missing += value;
    if (found === 'expired_but_spent' || found === 'unsettled_spent') sums.unrecorded += value;
    if (found === 'unsettled_spent' || found === 'unsettled_lapsed') report.unsettled++;
    if (found === 'unread') report.unread++;
    if (MISMATCH.includes(found)) {
      const { validBefore: _v, createdAt: _c, ...rest } = row;
      report.mismatches.push({ ...rest, verdict: found });
    }
  }
  report.paidRaw = sums.paid.toString();
  report.paidNotOnChainRaw = sums.missing.toString();
  report.spentNotRecordedRaw = sums.unrecorded.toString();
  return report;
}

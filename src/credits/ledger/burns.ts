import { expiryByGrant } from './arithmetic';
import { EXPIRY_ROWS } from './rows';

/**
 * Whose credits an operator burned.
 *
 * A debit used to come off the balance and off nothing else. The grants it
 * burned still read as whole, so a refund of one took its full amount: the
 * burned credits left the balance twice, once with the debit and once with
 * the refund. A debit now names the rows whose credits it burned, in
 * `metadata.burnedGrants` of its own `admin_adjust` row, and a refund takes
 * only what is left of its grant.
 */
export type BurnedGrant = { grantId: string; amount: number };

/** What a debit's row recorded of the grants it burned; nothing for a row that recorded none. */
export function burnedGrantsOf(metadata: unknown): BurnedGrant[] {
  const recorded = (metadata as any)?.burnedGrants;
  if (!Array.isArray(recorded)) return [];
  return recorded.filter(
    (part): part is BurnedGrant =>
      typeof part?.grantId === 'string' && Number.isInteger(part?.amount) && part.amount > 0,
  );
}

/** Behind the balance lock: how much operators burned of each row that added credits. */
export async function burnedByGrant(db: any, balanceId: string): Promise<Map<string, number>> {
  const debits: Array<{ metadata: unknown }> = await db.creditUsage.findMany({
    where: { creditBalanceId: balanceId, type: 'admin_adjust', amount: { lt: 0 } },
    select: { metadata: true },
  });
  const burned = new Map<string, number>();
  for (const debit of debits) {
    for (const part of burnedGrantsOf(debit.metadata)) {
      burned.set(part.grantId, (burned.get(part.grantId) ?? 0) + part.amount);
    }
  }
  return burned;
}

/**
 * Behind the balance lock: which rows a debit burns, `fromPurchased` of the
 * credits that do not expire and `fromPeriod` of the period's.
 *
 * What is left on a balance is its newest credits (the oldest are spent
 * first, as at expiry), so each bucket is burned newest first. A row gives
 * what it added less what expired of it and what was burned of it before; a
 * revoked grant has nothing left to give. A credit an operator minted is
 * burned like a purchased one. What no row can give was added before rows
 * said how (or is a debt being deepened) and is named for none.
 */
export async function burnByGrant(
  db: any,
  balanceId: string,
  fromPurchased: number,
  fromPeriod: number,
): Promise<BurnedGrant[]> {
  const sources: Array<{ id: string; amount: number; type: string; metadata: unknown }> =
    await db.creditUsage.findMany({
      where: {
        creditBalanceId: balanceId,
        OR: [{ type: 'grant' }, { type: 'admin_adjust', amount: { gt: 0 } }],
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { id: true, amount: true, type: true, metadata: true },
    });
  if (sources.length === 0) return [];
  const gone = await burnedByGrant(db, balanceId);
  const ended: Array<{ type: string; amount: number; metadata: unknown }> =
    await db.creditUsage.findMany({
      where: { creditBalanceId: balanceId, type: { in: [...EXPIRY_ROWS, 'purchase_reversal'] } },
      select: { type: true, amount: true, metadata: true },
    });
  const revoked = new Set<string>();
  for (const row of ended) {
    const meta = row.metadata as any;
    if (row.type === 'purchase_reversal') {
      if (typeof meta?.grantId === 'string') revoked.add(meta.grantId);
    } else if (typeof meta?.expiredGrantId === 'string') {
      gone.set(meta.expiredGrantId, (gone.get(meta.expiredGrantId) ?? 0) - row.amount);
    }
  }
  const left = sources
    .filter((s) => !revoked.has(s.id))
    .map((s) => ({
      id: s.id,
      room: s.amount - (gone.get(s.id) ?? 0),
      period: s.type === 'grant' && (s.metadata as any)?.bucket === 'period',
    }));
  const named = (parts: Array<{ grantId: string | null; amount: number }>) =>
    parts.filter((p): p is BurnedGrant => p.grantId !== null);
  return [
    ...named(
      expiryByGrant(
        fromPurchased,
        left.filter((s) => !s.period),
      ),
    ),
    ...named(
      expiryByGrant(
        fromPeriod,
        left.filter((s) => s.period),
      ),
    ),
  ];
}

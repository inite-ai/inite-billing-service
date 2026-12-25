import { expiryByGrant, heldFromPeriod, heldInPeriod } from './arithmetic';

/**
 * The ledger rows that say period credits expired, each naming the grant they
 * were part of in `metadata.expiredGrantId`:
 *
 * - `reset`: what was left in the period's bucket when the period turned
 *   over. It is also the mark of the turnover itself, which is why one of
 *   zero credits is written when nothing was left but a hold was open (see
 *   `CreditGrants.resetForPeriod`). An open hold reads "a `reset` newer than
 *   me" as "my period has ended".
 * - `expired`: period credits a hold was keeping when its period turned over,
 *   written when the hold ends without having used them. Not a `reset`,
 *   because it is not a turnover: written as one it would end the period of
 *   every other hold open on the balance.
 */
export const TURNOVER_ROW = 'reset';
export const HOLD_EXPIRY_ROW = 'expired';
export const EXPIRY_ROWS = [TURNOVER_ROW, HOLD_EXPIRY_ROW];

/**
 * Which grants `expired` period credits belonged to, behind the balance lock.
 *
 * The period-bucket grants of the balance, newest first, each with the room
 * it has left: its amount less what expiry rows already name it for. A grant
 * that was revoked has given its credits back already and takes none. With
 * `before`, only grants made before that moment: a hold's credits cannot have
 * come from a grant made after the hold.
 */
export async function expiredGrants(
  db: any,
  balanceId: string,
  expired: number,
  before?: Date,
): Promise<Array<{ grantId: string | null; amount: number }>> {
  if (expired <= 0) return [];
  const grants: Array<{ id: string; amount: number }> = await db.creditUsage.findMany({
    where: {
      creditBalanceId: balanceId,
      type: 'grant',
      metadata: { path: ['bucket'], equals: 'period' },
      ...(before ? { createdAt: { lt: before } } : {}),
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { id: true, amount: true },
  });
  if (grants.length === 0) return [{ grantId: null, amount: expired }];
  const ids = grants.map((g) => g.id);
  const expiries: Array<{ amount: number; metadata: unknown }> = await db.creditUsage.findMany({
    where: { creditBalanceId: balanceId, type: { in: EXPIRY_ROWS } },
    select: { amount: true, metadata: true },
  });
  const reversals: Array<{ metadata: unknown }> = await db.creditUsage.findMany({
    where: { creditBalanceId: balanceId, type: 'purchase_reversal' },
    select: { metadata: true },
  });
  const gone = new Map<string, number>();
  for (const row of expiries) {
    const id = (row.metadata as any)?.expiredGrantId;
    if (typeof id === 'string') gone.set(id, (gone.get(id) ?? 0) - row.amount);
  }
  const revoked = new Set(
    reversals.map((row) => (row.metadata as any)?.grantId).filter((id) => ids.includes(id)),
  );
  return expiryByGrant(
    expired,
    grants
      .filter((g) => !revoked.has(g.id))
      .map((g) => ({ id: g.id, room: g.amount - (gone.get(g.id) ?? 0) })),
  );
}

/**
 * Whether a hold is open on the balance that took credits from the period.
 * Such a hold has to be able to tell, when it ends, that the period it took
 * them from is over.
 */
export async function holdsPeriodCredits(db: any, balanceId: string): Promise<boolean> {
  const holds: Array<{ amount: number; metadata: unknown }> = await db.creditUsage.findMany({
    where: { creditBalanceId: balanceId, type: 'hold' },
    select: { amount: true, metadata: true },
  });
  return holds.some((h) => heldFromPeriod(h.metadata, Math.abs(h.amount)) > 0);
}

/**
 * Whether the period a hold took its credits from has ended, behind the
 * balance lock.
 *
 * By count: the hold recorded the balance's `periodSeq` when it was taken,
 * every turnover adds one, and both happen behind the same row lock, so a
 * higher number now means a turnover after the hold and an equal one means
 * none, whatever the clock said. Told by time (`a reset row newer than me`),
 * a hold and a turnover written in the same millisecond were read as "no
 * turnover since" and the hold's credits went back into the new period; a
 * turnover followed by a hold within one millisecond could be read the other
 * way, because the hold's time comes back cut to the millisecond.
 *
 * A hold written before the counter existed recorded no number and is told
 * by time, as it was.
 */
export async function periodTurnedOver(
  db: any,
  hold: { creditBalanceId: string; createdAt: Date; metadata: unknown },
): Promise<boolean> {
  const takenIn = heldInPeriod(hold.metadata);
  if (takenIn !== null) {
    const balance = await db.creditBalance.findUnique({
      where: { id: hold.creditBalanceId },
      select: { periodSeq: true },
    });
    return (balance?.periodSeq ?? 0) > takenIn;
  }
  const reset = await db.creditUsage.findFirst({
    where: {
      creditBalanceId: hold.creditBalanceId,
      type: TURNOVER_ROW,
      createdAt: { gt: hold.createdAt },
    },
    select: { id: true },
  });
  return !!reset;
}

import {
  expiryByGrant,
  grantedBeforeHold,
  heldFromPeriod,
  heldInPeriod,
  periodRecorded,
} from './arithmetic';
import { burnedByGrant } from './burns';
import { EXPIRY_ROWS, TURNOVER_ROW } from './rows';

export { TURNOVER_ROW, HOLD_EXPIRY_ROW, EXPIRY_ROWS } from './rows';

/** The hold whose credits are being placed: when it was taken, and in which period if it recorded one. */
export interface HoldTaken {
  at: Date;
  inPeriod: number | null;
}

/**
 * The period-bucket grants of a balance, newest first. With `hold`, only the
 * grants made before that hold was taken (see `grantedBeforeHold`): a hold's
 * credits cannot have come from a grant made after it.
 */
async function periodGrants(
  db: any,
  balanceId: string,
  hold?: HoldTaken,
): Promise<Array<{ id: string; amount: number }>> {
  const grants: Array<{ id: string; amount: number; createdAt: Date; metadata: unknown }> =
    await db.creditUsage.findMany({
      where: {
        creditBalanceId: balanceId,
        type: 'grant',
        metadata: { path: ['bucket'], equals: 'period' },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { id: true, amount: true, createdAt: true, metadata: true },
    });
  return hold ? grants.filter((grant) => grantedBeforeHold(grant, hold)) : grants;
}

/**
 * Which grants `expired` period credits belonged to, behind the balance lock.
 *
 * The period-bucket grants of the balance, newest first, each with the room
 * it has left: its amount less what expiry rows already name it for and what
 * an operator burned of it. A grant that was revoked has given its credits
 * back already and takes none. With `hold`, only grants made before that
 * hold was taken.
 */
export async function expiredGrants(
  db: any,
  balanceId: string,
  expired: number,
  hold?: HoldTaken,
): Promise<Array<{ grantId: string | null; amount: number }>> {
  if (expired <= 0) return [];
  const grants = await periodGrants(db, balanceId, hold);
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
  const gone = await burnedByGrant(db, balanceId);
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
 *
 * A turnover made by a release that does not count periods adds nothing to
 * the number. Such a release serves beside this one for about a minute at the
 * deploy that brings the counter in, and for as long as a rollback lasts. Its
 * `reset` rows are known by what they lack, the period they end
 * (`endsPeriod`), and one of those newer than the hold ends the hold's period
 * as it used to, by time.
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
    if ((balance?.periodSeq ?? 0) > takenIn) return true;
    const later: Array<{ metadata: unknown }> = await db.creditUsage.findMany({
      where: {
        creditBalanceId: hold.creditBalanceId,
        type: TURNOVER_ROW,
        createdAt: { gt: hold.createdAt },
      },
      select: { metadata: true },
    });
    return later.some((row) => periodRecorded(row.metadata, 'endsPeriod') === null);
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

/** The debt a turnover's mark carried into the new period and no ended hold has claimed back. */
function periodDebtOf(metadata: unknown): number {
  const debt = Number((metadata as any)?.periodDebt ?? 0);
  return Number.isInteger(debt) && debt > 0 ? debt : 0;
}

/**
 * Behind the balance lock: what becomes of `expired` period credits a hold
 * was keeping when its period turned over.
 *
 * They expire, each part named for its grant (`parts`), unless a refund of
 * their grant has taken them already. A refund takes all that is left of its
 * grant, held or not, so the credits of an open hold are out of the balance
 * and out of `totalGranted` from then on. Expiring them when the hold ends
 * would take them a second time, out of a period they were never part of.
 * Those are `returned`: the hold gives back to the bucket what the refund
 * took from it in advance, and the customer is left with exactly what a
 * release before the refund would have left.
 *
 * A turnover after the refund may have settled that advance already: a
 * bucket the refund left positive expired by that much less. Only what the
 * turnover carried as a debt (`periodDebt` on its mark, see
 * `CreditGrants.resetForPeriod`) is still owed back, and each return is
 * taken off that debt so two holds do not claim it twice.
 *
 * Which turnovers came after the refund is told by count: the refund recorded
 * the period it was made in (`revokedInPeriod`) and a turnover's rows the
 * period they end (`endsPeriod`), both behind the balance lock, so a turnover
 * that ends the refund's period or a later one came after it. Told by the
 * rows' times, a refund and the turnover after it written in the same
 * millisecond read as "no turnover since", and the hold gave back in full an
 * advance that turnover had already settled. Rows written before they
 * recorded a period are told by time, as they were.
 */
export async function expiredOfHold(
  db: any,
  balanceId: string,
  expired: number,
  hold: HoldTaken,
): Promise<{ parts: Array<{ grantId: string | null; amount: number }>; returned: number }> {
  if (expired <= 0) return { parts: [], returned: 0 };
  const reversals: Array<{ createdAt: Date; metadata: unknown }> = await db.creditUsage.findMany({
    where: { creditBalanceId: balanceId, type: 'purchase_reversal' },
    select: { createdAt: true, metadata: true },
  });
  const revokedAt = new Map<string, { at: Date; inPeriod: number | null }>();
  for (const row of reversals) {
    const id = (row.metadata as any)?.grantId;
    if (typeof id === 'string') {
      revokedAt.set(id, {
        at: row.createdAt,
        inPeriod: periodRecorded(row.metadata, 'revokedInPeriod'),
      });
    }
  }
  let returned = 0;
  if (revokedAt.size > 0) {
    const grants = await periodGrants(db, balanceId, hold);
    const gone = await burnedByGrant(db, balanceId);
    const turnovers: Array<{
      id: string;
      type: string;
      amount: number;
      createdAt: Date;
      metadata: unknown;
    }> = await db.creditUsage.findMany({
      where: { creditBalanceId: balanceId, type: { in: EXPIRY_ROWS } },
      select: { id: true, type: true, amount: true, createdAt: true, metadata: true },
    });
    for (const row of turnovers) {
      const id = (row.metadata as any)?.expiredGrantId;
      if (typeof id === 'string') gone.set(id, (gone.get(id) ?? 0) - row.amount);
    }
    const marks = turnovers
      .filter((row) => row.type === TURNOVER_ROW)
      .map((row) => ({
        id: row.id,
        createdAt: row.createdAt,
        ends: periodRecorded(row.metadata, 'endsPeriod'),
        metadata: (row.metadata ?? {}) as Record<string, any>,
        debt: periodDebtOf(row.metadata),
      }));
    const shares = expiryByGrant(
      expired,
      grants.map((g) => ({ id: g.id, room: g.amount - (gone.get(g.id) ?? 0) })),
    );
    for (const share of shares) {
      const refund = share.grantId ? revokedAt.get(share.grantId) : undefined;
      if (!refund) continue;
      const since = marks.filter((m) =>
        m.ends !== null && refund.inPeriod !== null
          ? m.ends >= refund.inPeriod
          : m.createdAt > refund.at,
      );
      const owed = Math.min(share.amount, ...since.map((m) => m.debt));
      if (owed <= 0) continue;
      returned += owed;
      for (const mark of since) {
        mark.debt -= owed;
        await db.creditUsage.update({
          where: { id: mark.id },
          data: { metadata: { ...mark.metadata, expiredGrantId: null, periodDebt: mark.debt } },
        });
      }
    }
  }
  return { parts: await expiredGrants(db, balanceId, expired - returned, hold), returned };
}

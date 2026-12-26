/**
 * The arithmetic of the two buckets a balance is made of: the period's
 * credits, which expire, and the purchased ones, which do not. `balance` is
 * the total of both. Whole credits in, whole credits out, nothing read or
 * written here.
 */

/** What is left of the period to expire or to spend: a bucket in debt holds nothing. */
export function periodLeft(periodBalance: number | null | undefined): number {
  return Math.max(periodBalance ?? 0, 0);
}

/** The part of a charge that comes out of the period: the credits that expire are spent first. */
export function periodShare(charge: number, periodBalance: number | null | undefined): number {
  return Math.min(charge, periodLeft(periodBalance));
}

/** The units and tier a settle reports, for the charge row; nothing when it reports none. */
export function actualUsage(data: { units?: number; modelTier?: string }) {
  return {
    ...(Number.isInteger(data.units) && data.units! > 0 ? { units: data.units } : {}),
    ...(data.modelTier ? { modelTier: data.modelTier } : {}),
  };
}

/**
 * What a hold took from the period, as its row recorded it, never more than
 * the hold itself. A row that recorded nothing readable took from purchased
 * credits.
 */
export function heldFromPeriod(metadata: unknown, held: number): number {
  const recorded = Number((metadata as any)?.heldFromPeriod ?? 0);
  return Number.isInteger(recorded) ? Math.min(Math.max(recorded, 0), held) : 0;
}

/**
 * The period a hold was taken in, as its row recorded it: the balance's
 * `periodSeq` at that moment. Null for a row that recorded none readable (a
 * hold written before the counter existed), which is told apart by time as it
 * used to be.
 */
export function heldInPeriod(metadata: unknown): number | null {
  return periodRecorded(metadata, 'heldInPeriod');
}

/**
 * The period a grant was made in, as its row recorded it: the balance's
 * `periodSeq` for a grant into a running period, and the number of the period
 * it opens for the grant of a turnover. Null for a row that recorded none (a
 * grant written before grants recorded one).
 */
export function grantedInPeriod(metadata: unknown): number | null {
  return periodRecorded(metadata, 'grantedInPeriod');
}

/**
 * Whether a period grant can be where a hold's credits came from: whether it
 * was made before the hold was taken.
 *
 * By count when both rows recorded their period. Both numbers were read
 * behind the balance's row lock, so a grant of an earlier period was made
 * before the hold and a grant of a later period after it, whatever the two
 * clocks said. Within one period the times decide, and a grant written in the
 * hold's own millisecond counts as made before it.
 *
 * Told by time alone (`created_at` earlier than the hold's), the grant a hold
 * was taken from was left out whenever the two were written in the same
 * millisecond: the hold's time is read cut to the millisecond and the grant's
 * is not, so the grant never compared as earlier. What the hold then let
 * expire was named for a grant of the period before, or for none, and a
 * refund of the real grant took those credits a second time.
 *
 * A grant that recorded no period, or a hold that recorded none, is told by
 * time as it was.
 */
export function grantedBeforeHold(
  grant: { createdAt: Date; metadata: unknown },
  hold: { at: Date; inPeriod: number | null },
): boolean {
  const granted = grantedInPeriod(grant.metadata);
  if (granted === null || hold.inPeriod === null) return grant.createdAt < hold.at;
  if (granted !== hold.inPeriod) return granted < hold.inPeriod;
  return grant.createdAt.getTime() <= hold.at.getTime();
}

/**
 * A period's number as a row recorded it under `field`: the balance's
 * `periodSeq` when the row was written. Null for a row that recorded none
 * readable (one written before the counter existed).
 */
export function periodRecorded(metadata: unknown, field: string): number | null {
  const recorded = (metadata as any)?.[field];
  return typeof recorded === 'number' && Number.isInteger(recorded) && recorded >= 0
    ? recorded
    : null;
}

/**
 * What a hold is settled for: `actual` clamped to what was held, so a settle
 * can never charge more than the hold; an amount that is not whole settles
 * for all of it.
 */
export function settledCharge(actual: number, held: number): number {
  return Number.isInteger(actual) ? Math.min(Math.max(actual, 0), held) : held;
}

/**
 * Of the period's credits a hold took, what a charge of `charge` leaves to go
 * back: the charge is counted against the period's credits first.
 */
export function periodLeftAfterCharge(fromPeriod: number, charge: number): number {
  return fromPeriod - Math.min(charge, fromPeriod);
}

/**
 * What goes back to the balance, and how much of it to the period, when
 * `back` credits return of which `periodPart` came from the period. If the
 * period turned over since, that part expired with it and is not put back:
 * it is `expired`, which has to leave `totalGranted` and be written to the
 * ledger as every other expiry is, or `balance = totalGranted - totalUsed`
 * stops being true by exactly that much.
 */
export function givenBack(
  back: number,
  periodPart: number,
  turnedOver: boolean,
): { give: number; toPeriod: number; expired: number } {
  return {
    give: turnedOver ? back - periodPart : back,
    toPeriod: turnedOver ? 0 : periodPart,
    expired: turnedOver ? periodPart : 0,
  };
}

/**
 * What an admin debit takes from the period: purchased credits first, only
 * the rest comes out of the period.
 */
export function adminDebitFromPeriod(
  balance: number,
  periodBalance: number | null | undefined,
  debit: number,
): number {
  const period = periodBalance ?? 0;
  const purchased = Math.max(balance - period, 0);
  return Math.max(debit - purchased, 0);
}

/**
 * How much of a grant already expired with its period, by the expiry rows that
 * name it (their amounts are negative), never more than the amount revoked.
 */
export function expiredOfGrant(resets: Array<{ amount: number }>, amount: number): number {
  return Math.min(
    resets.reduce((sum, r) => sum - r.amount, 0),
    amount,
  );
}

/**
 * Whose credits expired: `expired` credits shared among the period's grants,
 * given newest first with the room each has left (its amount less what
 * earlier expiry already took from it). The credits that are spent are the
 * oldest, so what is left to expire is the newest. One part per grant, never
 * more than its room; what no grant can take belongs to none (`grantId` null).
 */
export function expiryByGrant(
  expired: number,
  grants: Array<{ id: string; room: number }>,
): Array<{ grantId: string | null; amount: number }> {
  const parts: Array<{ grantId: string | null; amount: number }> = [];
  let left = expired;
  for (const grant of grants) {
    if (left <= 0) break;
    const part = Math.min(left, Math.max(grant.room, 0));
    if (part <= 0) continue;
    parts.push({ grantId: grant.id, amount: part });
    left -= part;
  }
  if (left > 0) parts.push({ grantId: null, amount: left });
  return parts;
}

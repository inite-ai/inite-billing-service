import { BadRequestException } from '@nestjs/common';
import { Decimal } from '@prisma/client/runtime/library';
import { MONEY_SCALE, MoneyInput, roundMoney, toMoney } from '../common/money';

/**
 * The money rules of the affiliate programme, in one place.
 *
 * Representation. Every amount here is a `Decimal` (the decimal.js class
 * Prisma returns for a `Decimal(19,4)` column), from the order's amount to the
 * row that is written: basis, rate, commission, balance, withdrawal, minimum.
 * No amount passes through a JS number on the way to a write or to a
 * comparison that decides one; a number or a string that arrives from outside
 * (a JSON body, a JSON column) is read by its decimal text, never by its
 * binary value.
 *
 * Rounding. A commission is `basis x rate`, rounded once to four decimal
 * places (`MONEY_SCALE`), half away from zero (`ROUND_HALF_UP`, the mode
 * `roundMoney` gives the rest of the ledger and the one decimal.js applied
 * here before this rule was written down, so stored values do not change).
 *
 * Per level. Each level's commission is computed from the whole basis and its
 * own rate, and rounded on its own. Levels are not shares of one pool: nothing
 * is carried from one level to the next and no remainder is allocated, so the
 * commissions of an order add up to the sum of the rounded levels, which can
 * differ from `basis x (sum of rates)` rounded once by at most half a
 * ten-thousandth per level.
 *
 * Sums. Balances, payouts and the credit to `Affiliate.totalEarned` are sums
 * of stored commission amounts. Stored amounts have four decimals, so the
 * sums are exact and are never rounded again.
 *
 * Refunds. A refund or chargeback voids the order's commissions whole
 * (`voidAffiliateCommissions`). A settled commission was credited to
 * `totalEarned` with its stored amount, and the same stored amount is what the
 * void takes back: the row's `amount` as the database returns it. A pending
 * commission was never credited and is only marked. A commission already
 * covered by a payout stands.
 */

/** The commission one level earns on an order: `basis x rate` at the stored scale. */
export function commissionFor(basis: MoneyInput | null | undefined, rate: MoneyInput): Decimal {
  return roundMoney(toMoney(basis).mul(toMoney(rate)));
}

/** What a service's affiliates must have settled before a withdrawal, when nothing says otherwise. */
export const DEFAULT_MIN_WITHDRAWAL = new Decimal(10);

/**
 * The minimum withdrawal of an affiliate's service.
 *
 * The column `Service.minWithdrawalAmount` is the source. It is nullable and
 * has no default, so a row nobody set it on holds null, and null means "not
 * set", not zero.
 *
 * `Service.metadata.minWithdrawalAmount` is read only when the column is
 * null. It is a fallback kept for existing rows: until this change the
 * metadata key was the only value read, and the admin service form (which
 * saves the metadata object as it is typed) is still the only way to write
 * either. A row with both set takes the column.
 *
 * With neither: `DEFAULT_MIN_WITHDRAWAL`.
 */
export function minWithdrawalOf(
  service: { minWithdrawalAmount?: MoneyInput | null; metadata?: unknown } | null | undefined,
): Decimal {
  const column = service?.minWithdrawalAmount;
  if (column !== null && column !== undefined) return toMoney(column);

  const legacy = (service?.metadata as { minWithdrawalAmount?: MoneyInput | null } | null)
    ?.minWithdrawalAmount;
  if (legacy !== null && legacy !== undefined) return toMoney(legacy);

  return DEFAULT_MIN_WITHDRAWAL;
}

/**
 * The amount a caller asked to withdraw, as a decimal. The HTTP route has
 * already checked it (`RequestWithdrawalDto`); this holds for a caller inside
 * the service too. An amount that is not a number, or is finer than the
 * ledger stores, is refused instead of being rounded into something the
 * caller did not ask for.
 */
export function requestedAmount(amount: MoneyInput): Decimal {
  let requested: Decimal;
  try {
    requested = toMoney(amount);
  } catch {
    throw new BadRequestException('amount must be a decimal number');
  }
  if (!requested.isFinite()) {
    throw new BadRequestException('amount must be a decimal number');
  }
  if (requested.decimalPlaces() > MONEY_SCALE) {
    throw new BadRequestException(`amount must have at most ${MONEY_SCALE} decimal places`);
  }
  return requested;
}

/**
 * A threshold written in a level's qualification criteria (a JSON number or
 * string), as a decimal. Null when it is not a number: the criterion is then
 * not applied, which is what comparing with it did before.
 */
export function criterionAmount(value: unknown): Decimal | null {
  try {
    const amount = toMoney(value as MoneyInput);
    return amount.isFinite() ? amount : null;
  } catch {
    return null;
  }
}

import { BadRequestException } from '@nestjs/common';

/**
 * What a charge request has to say before it can be priced: the checks of
 * `consume` and `creditsFor`, with their wording, and nothing that reads the
 * ledger or the feature registry.
 */

/** The terms a charge is priced by: a flat amount, or a metered feature and its units. */
export interface ChargeTerms {
  amount?: number;
  featureCode?: string;
  units?: number;
  modelTier?: string;
}

export const HOLD_NEEDS_KEY = 'A hold needs an idempotencyKey';
export const METERING_UNAVAILABLE = 'Metered consumption is not available';
export const UNITS_REQUIRED = 'units (positive integer) is required with featureCode';
export const AMOUNT_OR_FEATURE_REQUIRED = 'Either amount (>= 0) or featureCode+units is required';

/** A charge that names a feature is metered; any other is the legacy flat amount. */
export function isMetered(data: { featureCode?: string }): boolean {
  return !!data.featureCode;
}

/** A hold is found again by its key, so it cannot be taken without one. */
export function assertHoldHasKey(data: { hold?: boolean; idempotencyKey?: string }): void {
  if (data.hold && !data.idempotencyKey) {
    throw new BadRequestException(HOLD_NEEDS_KEY);
  }
}

/** A metered charge needs a registry to price it by. */
export function assertMeteringAvailable(metering: unknown): void {
  if (!metering) throw new BadRequestException(METERING_UNAVAILABLE);
}

/**
 * A metered charge names at least one unit, and whole ones: units are stored
 * and counted against quotas as integers, and a fraction that got this far
 * was cut down to a whole number on the way into the row.
 */
export function assertUnits(units: number | undefined): void {
  if (!units || !Number.isInteger(units) || units < 1) {
    throw new BadRequestException(UNITS_REQUIRED);
  }
}

/**
 * The flat amount a charge is made for: whole credits, none of them negative.
 * `consume` and `creditsFor` check it the same way. They did not: `consume`
 * took any number that was not negative, so 1.5 was charged as 1, 0.5 as a
 * charge of nothing, and NaN went to the database to be refused there.
 */
export function flatCredits(amount: unknown): number {
  if (typeof amount !== 'number' || !Number.isInteger(amount) || amount < 0) {
    throw new BadRequestException(AMOUNT_OR_FEATURE_REQUIRED);
  }
  return amount;
}

/** The same check, for `consume`, which reads the amount where it stands. */
export function assertFlatAmount(amount: unknown): asserts amount is number {
  flatCredits(amount);
}

/**
 * A charge of nothing that leaves nothing behind: a flat amount of zero that
 * is not a hold. It used to write a row of zero and keep its key for good. A
 * hold of zero keeps its row, since it is found again by its key, and so does
 * a metered charge, whose row is what quotas count.
 */
export function chargesNothing(
  data: { featureCode?: string; hold?: boolean },
  credits: number,
): boolean {
  return credits === 0 && !data.hold && !isMetered(data);
}

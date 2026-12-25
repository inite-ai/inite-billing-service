import { BadRequestException } from '@nestjs/common';
import {
  actualUsage,
  adminDebitFromPeriod,
  expiredOfGrant,
  givenBack,
  heldFromPeriod,
  periodLeft,
  periodLeftAfterCharge,
  periodShare,
  settledCharge,
} from '../src/credits/ledger/arithmetic';
import {
  AMOUNT_OR_FEATURE_REQUIRED,
  assertFlatAmount,
  assertHoldHasKey,
  assertMeteringAvailable,
  assertUnits,
  flatCredits,
  HOLD_NEEDS_KEY,
  isMetered,
  METERING_UNAVAILABLE,
  UNITS_REQUIRED,
} from '../src/credits/ledger/pricing';

/**
 * The checks and sums of the credit ledger that need no database: what a
 * charge request must say, and how credits divide between the period's
 * bucket and the purchased one.
 */
describe('what a charge request must say', () => {
  const refuses = (fn: () => unknown, message: string) => {
    expect(fn).toThrow(BadRequestException);
    expect(fn).toThrow(message);
  };

  it('is metered when it names a feature', () => {
    expect(isMetered({ featureCode: 'chat' })).toBe(true);
    expect(isMetered({ featureCode: '' })).toBe(false);
    expect(isMetered({})).toBe(false);
  });

  it('a hold needs a key; a charge that is not a hold does not', () => {
    refuses(() => assertHoldHasKey({ hold: true }), HOLD_NEEDS_KEY);
    refuses(() => assertHoldHasKey({ hold: true, idempotencyKey: '' }), HOLD_NEEDS_KEY);
    expect(() => assertHoldHasKey({ hold: true, idempotencyKey: 'k' })).not.toThrow();
    expect(() => assertHoldHasKey({})).not.toThrow();
  });

  it('a metered charge needs a registry and at least one unit', () => {
    refuses(() => assertMeteringAvailable(undefined), METERING_UNAVAILABLE);
    expect(() => assertMeteringAvailable({})).not.toThrow();
    for (const units of [undefined, 0, -1, 0.5, NaN]) {
      refuses(() => assertUnits(units), UNITS_REQUIRED);
    }
    expect(() => assertUnits(1)).not.toThrow();
    // Whole units are the DTO's rule, not this one's.
    expect(() => assertUnits(1.5)).not.toThrow();
  });

  it('consume takes any flat amount that is a number and not negative', () => {
    for (const amount of [undefined, null, '3', -1, -0.1]) {
      refuses(() => assertFlatAmount(amount), AMOUNT_OR_FEATURE_REQUIRED);
    }
    for (const amount of [0, 1, 1.5]) expect(() => assertFlatAmount(amount)).not.toThrow();
  });

  it('creditsFor prices a flat charge only in whole credits', () => {
    expect(flatCredits(0)).toBe(0);
    expect(flatCredits(7)).toBe(7);
    for (const amount of [undefined, null, '3', -1, 1.5, NaN, Infinity]) {
      refuses(() => flatCredits(amount), AMOUNT_OR_FEATURE_REQUIRED);
    }
  });
});

describe('how credits divide between the buckets', () => {
  it('a period bucket in debt, or absent, has nothing left', () => {
    expect(periodLeft(4)).toBe(4);
    expect(periodLeft(0)).toBe(0);
    expect(periodLeft(-2)).toBe(0);
    expect(periodLeft(null)).toBe(0);
    expect(periodLeft(undefined)).toBe(0);
  });

  it('a charge spends the period first, up to what it holds', () => {
    expect(periodShare(6, 4)).toBe(4);
    expect(periodShare(3, 4)).toBe(3);
    expect(periodShare(3, -2)).toBe(0);
    expect(periodShare(3, null)).toBe(0);
    expect(periodShare(0, 4)).toBe(0);
  });

  it('a settle reports units only as a positive whole number, and a tier only when named', () => {
    expect(actualUsage({ units: 3, modelTier: 'large' })).toEqual({ units: 3, modelTier: 'large' });
    expect(actualUsage({ units: 0, modelTier: '' })).toEqual({});
    expect(actualUsage({ units: 1.5 })).toEqual({});
    expect(actualUsage({ units: -2 })).toEqual({});
    expect(actualUsage({})).toEqual({});
  });

  it("reads a hold's period share from its row, never more than the hold", () => {
    expect(heldFromPeriod({ heldFromPeriod: 4 }, 6)).toBe(4);
    expect(heldFromPeriod({ heldFromPeriod: 9 }, 6)).toBe(6);
    expect(heldFromPeriod({ heldFromPeriod: -1 }, 6)).toBe(0);
    expect(heldFromPeriod({ heldFromPeriod: '4' }, 6)).toBe(4);
    expect(heldFromPeriod({ heldFromPeriod: 1.5 }, 6)).toBe(0);
    expect(heldFromPeriod({ heldFromPeriod: 'x' }, 6)).toBe(0);
    expect(heldFromPeriod({}, 6)).toBe(0);
    expect(heldFromPeriod(null, 6)).toBe(0);
  });

  it('settles a hold for no more than it took, and a fraction for all of it', () => {
    expect(settledCharge(2, 6)).toBe(2);
    expect(settledCharge(0, 6)).toBe(0);
    expect(settledCharge(9, 6)).toBe(6);
    expect(settledCharge(-3, 6)).toBe(0);
    expect(settledCharge(2.5, 6)).toBe(6);
    expect(settledCharge(NaN, 6)).toBe(6);
  });

  it("counts a settle's charge against the period's credits first", () => {
    expect(periodLeftAfterCharge(4, 1)).toBe(3);
    expect(periodLeftAfterCharge(4, 4)).toBe(0);
    expect(periodLeftAfterCharge(4, 5)).toBe(0);
    expect(periodLeftAfterCharge(0, 5)).toBe(0);
  });

  it('gives back everything, unless the period turned over: then its part is gone', () => {
    expect(givenBack(6, 4, false)).toEqual({ give: 6, toPeriod: 4 });
    expect(givenBack(6, 4, true)).toEqual({ give: 2, toPeriod: 0 });
    expect(givenBack(6, 0, false)).toEqual({ give: 6, toPeriod: 0 });
    expect(givenBack(4, 4, true)).toEqual({ give: 0, toPeriod: 0 });
  });

  it('an admin debit takes purchased credits first', () => {
    // 10 in all, 4 of them the period's: 6 purchased.
    expect(adminDebitFromPeriod(10, 4, 5)).toBe(0);
    expect(adminDebitFromPeriod(10, 4, 6)).toBe(0);
    expect(adminDebitFromPeriod(10, 4, 8)).toBe(2);
    expect(adminDebitFromPeriod(10, null, 8)).toBe(0);
    // A period in debt makes the purchased part larger than the balance.
    expect(adminDebitFromPeriod(3, -2, 5)).toBe(0);
    expect(adminDebitFromPeriod(0, 0, 0)).toBe(0);
  });

  it('a grant has expired by what its reset rows took, never more than is revoked', () => {
    expect(expiredOfGrant([], 5)).toBe(0);
    expect(expiredOfGrant([{ amount: -2 }], 5)).toBe(2);
    expect(expiredOfGrant([{ amount: -2 }, { amount: -1 }], 5)).toBe(3);
    expect(expiredOfGrant([{ amount: -9 }], 5)).toBe(5);
  });

  describe('chargedOnTheseTerms', () => {
    const { chargedOnTheseTerms } = jest.requireActual('../src/credits/ledger/pricing');
    const flat = { type: 'consume', amount: -5, metadata: {} };

    it('takes a flat charge for the same amount, and no other', () => {
      expect(chargedOnTheseTerms(flat, { amount: 5 }, 5)).toBe(true);
      expect(chargedOnTheseTerms(flat, { amount: 6 }, 6)).toBe(false);
      expect(chargedOnTheseTerms(flat, { featureCode: 'f', units: 1 }, 5)).toBe(false);
    });

    it('compares a metered charge by what was asked, not by its price', () => {
      const row = { type: 'consume', amount: -8, featureCode: 'f', units: 2, modelTier: null };
      expect(chargedOnTheseTerms(row, { featureCode: 'f', units: 2 }, 99)).toBe(true);
      expect(chargedOnTheseTerms(row, { featureCode: 'f', units: 3 }, 8)).toBe(false);
      expect(chargedOnTheseTerms(row, { featureCode: 'f', units: 2, modelTier: 'x' }, 8)).toBe(
        false,
      );
      expect(chargedOnTheseTerms(row, { featureCode: 'g', units: 2 }, 8)).toBe(false);
      expect(chargedOnTheseTerms(row, { amount: 8 }, 8)).toBe(false);
    });

    it('compares a hold that ended by what it held', () => {
      const settled = { type: 'consume', amount: -4, metadata: { held: 10, heldFromPeriod: 0 } };
      expect(chargedOnTheseTerms(settled, { amount: 10 }, 10)).toBe(true);
      expect(chargedOnTheseTerms(settled, { amount: 4 }, 4)).toBe(false);
      const released = { type: 'release', amount: 0, metadata: { held: 10, heldFromPeriod: 3 } };
      expect(chargedOnTheseTerms(released, { amount: 10 }, 10)).toBe(true);
      // A row from before `held` was recorded cannot say: it is not refused.
      const old = { type: 'consume', amount: -4, metadata: { heldFromPeriod: 0 } };
      expect(chargedOnTheseTerms(old, { amount: 10 }, 10)).toBe(true);
      const metered = { ...settled, featureCode: 'f', units: 7 };
      expect(chargedOnTheseTerms(metered, { featureCode: 'f', units: 2 }, 10)).toBe(true);
    });

    it('compares an open hold as it was taken', () => {
      const open = { type: 'hold', amount: -10, metadata: { held: 10, heldFromPeriod: 0 } };
      expect(chargedOnTheseTerms(open, { amount: 10 }, 10)).toBe(true);
      expect(chargedOnTheseTerms(open, { amount: 11 }, 11)).toBe(false);
    });
  });
});

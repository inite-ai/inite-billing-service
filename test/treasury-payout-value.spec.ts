import { payoutValue } from '../src/wallet/treasury.service';

/**
 * A card top-up is paid out in USDC for what the buyer paid. The payout read
 * the list price instead, so an order whose amount a promo code had lowered
 * (to nothing, with a full discount) was still paid out in full.
 */
describe('what a paid top-up order is owed', () => {
  const order = (amount: unknown, listed: unknown = 100, currency = 'USD') => ({
    amount,
    currency,
    price: { amount: listed },
  });

  it('is the amount the order was paid at', () => {
    expect(payoutValue(order('100'))).toBe(100_000_000n);
    expect(payoutValue(order('100.0000'))).toBe(100_000_000n);
    expect(payoutValue(order('40.5'))).toBe(40_500_000n);
  });

  it('is nothing for an order paid nothing', () => {
    expect(payoutValue(order('0'))).toBe(0n);
    expect(payoutValue(order(0))).toBe(0n);
  });

  it('is never above the list price', () => {
    expect(payoutValue(order('500', 100))).toBe(100_000_000n);
  });

  it('is nothing for an amount it cannot read or an order not in dollars', () => {
    expect(payoutValue(order('-5'))).toBe(0n);
    expect(payoutValue(order('1e3'))).toBe(0n);
    expect(payoutValue(order(null))).toBe(0n);
    expect(payoutValue(order('100', 100, 'EUR'))).toBe(0n);
  });
});

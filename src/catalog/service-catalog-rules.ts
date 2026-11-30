import { BadRequestException } from '@nestjs/common';

/**
 * The family's rules for what a service may write into its own catalogue
 * through /v1/service/catalog (its x-api-key). A product sells its catalogue
 * from its own admin (inite.education's sales screen, 28.11.2026), so billing
 * holds the line the admins hold when they write rows by hand:
 *
 *  - entitlements only in the service's own namespace: every key a product
 *    grants (`metadata.entitlements`, `entitlementKey`, `entitlementTemplate`)
 *    starts with `<service code>:` or with a prefix the service's own
 *    products already grant (rent's `rent:` under the code `inite-rent`,
 *    content's `gen_text:`, education's old `course:`). The namespace is read
 *    from the service's rows, never listed in code; a prefix no product of
 *    the service grants yet is refused, so a service cannot start minting
 *    another's keys (`rent:` from education).
 *  - no priced seats: people are a plan limit (`metadata.limits.users`), never
 *    a quantity or a per-seat price (docs/catalog/family-subscriptions-2026-10.json).
 *  - prices only in the family's currencies (the ones @inite/billing/currency
 *    reads a reader's country into), upper case.
 *  - no open products: their bounds and daily caps are billing's admins' to set.
 */

/** The currencies the family prices in: @inite/billing/currency's countries' currencies. */
export const FAMILY_CURRENCIES = ['USD', 'BRL', 'EUR', 'RUB', 'MXN', 'CLP', 'COP', 'ARS'] as const;

/** Product types a service may create for itself. */
const SERVICE_PRODUCT_TYPES = new Set(['subscription', 'one_time']);

/** Metadata that would price a seat. */
const SEAT_FIELDS = ['perSeat', 'pricePerSeat', 'seats', 'seatPrice', 'quantity'];

/** A key's namespace: everything up to and including its first colon, or the whole key. */
export function prefixOf(key: string): string {
  const i = key.indexOf(':');
  return i < 0 ? key : key.slice(0, i + 1);
}

/** The namespaces a service's products grant today (its rows' metadata). */
export function heldPrefixes(metadatas: readonly unknown[]): Set<string> {
  return new Set(metadatas.flatMap((m) => grantedKeys(m).map(prefixOf)));
}

/** Every entitlement key (or template) a product's metadata grants. */
export function grantedKeys(metadata: unknown): string[] {
  const m = (metadata ?? {}) as Record<string, unknown>;
  const keys: string[] = [];
  if (Array.isArray(m.entitlements))
    for (const k of m.entitlements) if (typeof k === 'string') keys.push(k);
  if (typeof m.entitlementKey === 'string') keys.push(m.entitlementKey);
  if (typeof m.entitlementTemplate === 'string') keys.push(m.entitlementTemplate);
  return keys;
}

function seatField(metadata: unknown): string | null {
  const m = (metadata ?? {}) as Record<string, unknown>;
  return SEAT_FIELDS.find((f) => f in m) ?? null;
}

/**
 * Why a service may not write this product, or null. `held` is the
 * namespaces the service's products already grant (heldPrefixes); `before`
 * is the product's metadata as it stands (an update), so keys it already
 * grants stay.
 */
export function productRefusal(
  serviceCode: string,
  product: { type?: string; metadata?: unknown },
  before?: unknown,
  held: ReadonlySet<string> = new Set(),
): string | null {
  if (product.type !== undefined && !SERVICE_PRODUCT_TYPES.has(product.type)) {
    return `a service creates subscription or one_time products only, not ${product.type}`;
  }
  const seat = seatField(product.metadata);
  if (seat)
    return `metadata.${seat}: people are a plan limit (metadata.limits.users), never a priced seat`;
  const kept = new Set(grantedKeys(before));
  const prefix = `${serviceCode}:`;
  const foreign = grantedKeys(product.metadata).filter(
    (k) => !k.startsWith(prefix) && !kept.has(k) && !held.has(prefixOf(k)),
  );
  if (foreign.length) {
    return `entitlements must start with "${prefix}" or a prefix this service already grants: ${foreign.join(', ')}`;
  }
  return null;
}

/** Why a service may not write this price, or null. */
export function priceRefusal(price: { currency?: string; metadata?: unknown }): string | null {
  if (
    price.currency !== undefined &&
    !(FAMILY_CURRENCIES as readonly string[]).includes(price.currency)
  ) {
    return `currency ${price.currency} is not one the family prices in (${FAMILY_CURRENCIES.join(', ')})`;
  }
  const seat = seatField(price.metadata);
  if (seat) return `metadata.${seat}: people are a plan limit, never a priced seat`;
  return null;
}

export function refuse(reason: string | null): void {
  if (reason) throw new BadRequestException(reason);
}

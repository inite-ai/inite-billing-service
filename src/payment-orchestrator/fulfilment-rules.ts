/**
 * What a product grants and which provider subscription a paid attempt names.
 * Read from the rows as given: no database, no rail call.
 */

export function extractEntitlementKeys(product: any): string[] {
  // Extract entitlement keys from product metadata
  // Format: metadata.entitlements = ["key1", "key2"] or metadata.entitlementKey = "key1"
  const metadata = product.metadata || {};
  if (Array.isArray(metadata.entitlements)) {
    return metadata.entitlements;
  }
  if (typeof metadata.entitlementKey === 'string') {
    return [metadata.entitlementKey];
  }
  // Default: use product code as entitlement key
  return [product.code];
}

/**
 * Extract provider subscription ID + rail from a PaymentIntent.
 *
 * Each rail records the provider's subscription identifier in a slightly
 * different place — Stripe puts it in the snapshot from the API, Lava
 * reuses the contract ID, Apple uses originalTransactionId, etc. PROMO
 * has no provider, so the linkage is null.
 */
export function extractProviderSubscriptionLinkage(intent: any): {
  providerSubscriptionId: string | null;
  rail: string | null;
} {
  if (!intent) return { providerSubscriptionId: null, rail: null };
  const snapshot = (intent.snapshot as Record<string, any>) || {};
  const rail = intent.rail || null;

  let providerSubscriptionId: string | null = null;
  switch (rail) {
    case 'STRIPE':
      providerSubscriptionId =
        snapshot.subscription ||
        (typeof snapshot.id === 'string' && snapshot.id.startsWith('sub_') ? snapshot.id : null);
      break;
    case 'LAVA':
      // Lava reuses the contract ID as the subscription anchor; later
      // recurring contracts reference this one via parentContractId. A
      // one-off payment has no contract that recurs: linked to one, billing
      // would wait for a renewal lava.top will never make.
      providerSubscriptionId =
        snapshot.periodicity === 'ONE_TIME' ? null : intent.providerIntentId || null;
      break;
    case 'APPLE_IAP':
      // Apple identifies an auto-renewable subscription by its ORIGINAL
      // transaction id — constant across renewals. The per-renewal
      // transactionId changes each cycle, so renewal/cancel webhooks (which
      // anchor on originalTransactionId) must resolve to the same value we
      // persist here. The snapshot may hold it camelCase (raw StoreKit
      // transaction) or snake_case (our createPaymentIntent metadata); fall
      // back to providerIntentId, which equals originalTransactionId for the
      // first purchase.
      providerSubscriptionId =
        snapshot.originalTransactionId ||
        snapshot.apple_original_transaction_id ||
        intent.providerIntentId ||
        null;
      break;
    case 'GOOGLE_PLAY':
      // Google identifies a subscription by its purchase token, which we
      // persist as the PaymentIntent providerIntentId at creation. The paid
      // transition overwrites the snapshot with the SubscriptionPurchaseV2
      // object (which does not echo the token), so providerIntentId is the
      // reliable anchor.
      providerSubscriptionId =
        intent.providerIntentId || snapshot.google_purchase_token || snapshot.purchaseToken || null;
      break;
    case 'PROMO':
    case 'CRYPTO':
    case 'ONE':
    default:
      providerSubscriptionId = null;
  }

  return { providerSubscriptionId, rail };
}

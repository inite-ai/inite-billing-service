/** Longer than any id a service uses; an order's metadata is free-form. */
const MAX_COMPANY_ID = 128;

/**
 * The selling service's own account the order was bought for. Billing does not
 * know what it means: it is carried from the order to the credit events, or
 * null when the order does not name one.
 */
export function orderCompanyId(metadata: unknown): string | null {
  const value = (metadata as Record<string, unknown> | null | undefined)?.company_id;
  if (typeof value !== 'string') return null;
  const id = value.trim();
  return id && id.length <= MAX_COMPANY_ID ? id : null;
}

/**
 * The metadata of a checkout or a trial as its caller may set it.
 * `company_id` names an account in the selling service, and only that
 * service knows which account a purchase is for: it is taken from a service
 * key and dropped from a person's token.
 */
export function callerMetadata<T extends Record<string, any>>(
  caller: { isService?: unknown } | null | undefined,
  metadata: T | undefined,
): T | undefined {
  if (caller?.isService === true || !metadata || typeof metadata !== 'object') return metadata;
  if (!('company_id' in metadata)) return metadata;
  const { company_id: _dropped, ...rest } = metadata;
  return rest as T;
}

/**
 * The company of a subscription, for the orders billing opens itself (a
 * renewal, a plan change): they are not bought through a checkout that could
 * name one. The company the subscription itself names (its trial named one)
 * comes first: a trial has no paid order to derive it from. Otherwise two
 * companies among the orders that paid for it, or none, is null: the service
 * reviews it rather than billing guessing.
 */
export async function subscriptionCompanyId(
  db: any,
  sub: { id: string; userId: string; priceId: string; companyId?: string | null },
): Promise<string | null> {
  const own = orderCompanyId({ company_id: sub.companyId });
  if (own) return own;
  const orders = await db.order.findMany({
    where: {
      userId: sub.userId,
      status: 'paid',
      OR: [
        { mode: 'SUBSCRIPTION', priceId: sub.priceId },
        { metadata: { path: ['subscription_id'], equals: sub.id } },
        { metadata: { path: ['subscriptionRenewal', 'subscriptionId'], equals: sub.id } },
        { metadata: { path: ['planChange', 'subscriptionId'], equals: sub.id } },
      ],
    },
    select: { metadata: true },
  });
  const ids = new Set(
    orders.map((o: any) => orderCompanyId(o.metadata)).filter((id: string | null) => id !== null),
  );
  return ids.size === 1 ? ([...ids][0] as string) : null;
}

/** What a grant was for, kept on its ledger row and sent with its event. */
export interface CreditGrantSource {
  source: 'subscription' | 'pack' | 'trial';
  periodStart?: Date;
  periodEnd?: Date;
  companyId?: string | null;
}

/** Credits a price or product defines: null when it defines none. */
export function definedCredits(value: unknown): number | null {
  if (value === undefined || value === null || value === '' || value === 0) return null;
  const amount = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  // Thrown, not skipped: a paid order must not quietly grant nothing.
  if (typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount < 0) {
    throw new Error('Credits must be a non-negative whole number');
  }
  return amount || null;
}

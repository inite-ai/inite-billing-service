import { getAddress, isAddress } from 'viem';

/**
 * A wallet top-up as a product: an order for $N that the treasury pays out as
 * N USDC to an INITE wallet. It is money passing through, not a sale: nothing
 * is taken off it (promo-codes.service.ts) and nothing is earned on it.
 *
 * The order names the wallet in `metadata.walletTopup.address`. That address
 * is the buyer's own INITE wallet, and nothing else: checked when the order
 * is opened and again before the treasury pays.
 */

/** Whether the product is a wallet top-up (`metadata.walletTopup === true`). */
export function isWalletTopupProduct(product: { metadata?: unknown } | null | undefined): boolean {
  return (product?.metadata as Record<string, unknown> | null | undefined)?.walletTopup === true;
}

/** The address a top-up order names, checksummed, or null when it names none. */
export function topupAddress(orderMetadata: unknown): `0x${string}` | null {
  const named = (orderMetadata as Record<string, any> | null | undefined)?.walletTopup?.address;
  if (typeof named !== 'string' || !isAddress(named, { strict: false })) return null;
  return getAddress(named);
}

/**
 * The address a top-up order for `ownerId` pays to, or null: the INITE wallet
 * at the named address, when it is that owner's.
 */
export async function ownTopupAddress(
  db: {
    wallet: {
      findUnique(args: { where: { address: string } }): Promise<{ ownerDid: string } | null>;
    };
  },
  ownerId: string,
  orderMetadata: unknown,
): Promise<`0x${string}` | null> {
  const address = topupAddress(orderMetadata);
  if (!address) return null;
  const wallet = await db.wallet.findUnique({ where: { address } });
  return wallet && wallet.ownerDid === ownerId ? address : null;
}

import { createHash, randomBytes } from 'node:crypto';

/** What a caller may send as an idempotency key: 16 to 128 visible ASCII characters (x402 `payment-identifier`). */
const KEY = /^[\x21-\x7e]{16,128}$/;

export const validKey = (key: unknown): key is string => typeof key === 'string' && KEY.test(key);

export interface BoundPayment {
  /** Whose payment it is: an agent's id or a wallet's id, so two payers never share a nonce. */
  payer: string;
  from: string;
  method: string;
  url: string;
  body?: string;
  asset: string;
  payTo: string;
  value: bigint;
  key: string;
  /**
   * Set for a payment priced as a maximum. An exact payment spends a USDC
   * nonce and an `upto` one a Permit2 nonce: two ledgers, so the same 32
   * bytes could be settled once in each. With the scheme in the digest the
   * two are different payments here as they are on chain, each recorded and
   * counted against the limits on its own.
   */
  scheme?: 'upto';
}

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

/**
 * The EIP-3009 nonce of a payment made under an idempotency key: a digest of
 * the request and the terms it is paid on.
 *
 * A random nonce makes every signature a new spendable authorization, so a
 * repeated `pay` paid twice. With this one the same request under the same
 * key signs the same nonce again, and USDC itself settles a nonce once.
 * Anything that differs (the URL, the body, the payee, the amount) is another
 * nonce, so a key cannot be replayed onto a different purchase.
 */
export function boundNonce(input: BoundPayment): `0x${string}` {
  const fields = [
    'inite-wallet-pay/1',
    input.payer,
    input.from.toLowerCase(),
    input.method.toUpperCase(),
    input.url,
    sha256(input.body ?? ''),
    input.asset.toLowerCase(),
    input.payTo.toLowerCase(),
    input.value.toString(),
    input.key,
    // Appended only for `upto`, so the nonces of exact payments made before
    // this are what they were.
    ...(input.scheme ? [input.scheme] : []),
  ];
  return `0x${sha256(JSON.stringify(fields))}`;
}

export const randomNonce = (): `0x${string}` => `0x${randomBytes(32).toString('hex')}`;

/**
 * What the gateway signs about a paid call: the offer it made and the receipt
 * for what it delivered.
 *
 * WHY. With x402 the payer's signature covers the money, and with a bound
 * nonce (`boundNonce`) the terms too. The seller's side was still only its
 * word: nothing showed that the gateway had offered those terms, or what it
 * gave for the payment. A signed offer says "I offered this call at this
 * price"; a signed receipt says "this payment, under these terms, bought this
 * answer". With the offer, the receipt and the chain's record of the spent
 * nonce, somebody who trusts neither side can check the whole purchase.
 *
 * The form is x402's signed offers and receipts (specs/extensions/
 * extension-offer-and-receipt.md), `format: "jws"`, with the members of
 * `ai.inite/paid-calls` beside x402's own. The key is Ed25519, one for each
 * server, made again from KEY_SEAL_SECRET each time and stored nowhere. It
 * signs statements and moves no money. Its public half is in the server's
 * DID document, `<gateway>/mcp/s/<slug>/did.json`.
 */
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  sign,
  verify,
  KeyObject,
} from 'node:crypto';
import { canSeal, derivedSeed } from '../common/key-seal';
import { canonical } from './paid-calls';

const PURPOSE = 'mcp-signed-terms';
/** PKCS#8 for an Ed25519 private key is these bytes and then the 32-byte seed. */
const PKCS8_ED25519 = Buffer.from('302e020100300506032b657004220420', 'hex');
const b64 = (data: Buffer | string) => Buffer.from(data).toString('base64url');

export interface Signed {
  format: 'jws';
  signature: string;
}

export interface Signer {
  /** The DID of the server: `did:web:<host>:mcp:s:<slug>`. */
  did: string;
  kid: string;
  jwk: { kty: 'OKP'; crv: 'Ed25519'; x: string };
  sign(payload: Record<string, unknown>): Signed;
}

/** `https://host/mcp/s/slug` as a did:web identifier, which resolves to `<that>/did.json`. */
export function didOf(resource: string): string {
  const url = new URL(resource);
  const path = url.pathname.split('/').filter(Boolean).map(encodeURIComponent);
  return ['did:web', encodeURIComponent(url.host), ...path].join(':');
}

/** RFC 7638: the name of a key is the hash of its required members, in order. */
const thumbprint = (jwk: { crv: string; kty: string; x: string }) =>
  createHash('sha256')
    .update(JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x }))
    .digest('base64url');

/** The signer of one server, or null where no key can be made (no KEY_SEAL_SECRET). */
export function signerOf(serverId: string, resource: string): Signer | null {
  if (!canSeal()) return null;
  const key = createPrivateKey({
    key: Buffer.concat([PKCS8_ED25519, derivedSeed(PURPOSE, serverId)]),
    format: 'der',
    type: 'pkcs8',
  });
  const { x } = createPublicKey(key).export({ format: 'jwk' }) as { x: string };
  const jwk = { kty: 'OKP' as const, crv: 'Ed25519' as const, x };
  const did = didOf(resource);
  const kid = `${did}#${thumbprint(jwk)}`;
  return {
    did,
    kid,
    jwk,
    sign(payload) {
      // JCS, so that a verifier in any language signs and reads the same bytes.
      const input = `${b64(JSON.stringify({ alg: 'EdDSA', kid }))}.${b64(canonical(payload))}`;
      return { format: 'jws', signature: `${input}.${b64(sign(null, Buffer.from(input), key))}` };
    },
  };
}

/** The DID document that says which key signs for a server. */
export function didDocument(signer: Signer): Record<string, unknown> {
  return {
    '@context': ['https://www.w3.org/ns/did/v1', 'https://w3id.org/security/suites/jws-2020/v1'],
    id: signer.did,
    verificationMethod: [
      {
        id: signer.kid,
        type: 'JsonWebKey2020',
        controller: signer.did,
        publicKeyJwk: signer.jwk,
      },
    ],
    assertionMethod: [signer.kid],
  };
}

/** The payload of a compact JWS if `jwk` signed it, else null. */
export function read(
  jws: string,
  jwk: { kty: string; crv: string; x: string },
): { header: Record<string, any>; payload: Record<string, any> } | null {
  const [head, body, signature, ...rest] = jws.split('.');
  if (!head || !body || !signature || rest.length) return null;
  try {
    const header = JSON.parse(Buffer.from(head, 'base64url').toString('utf8'));
    if (header?.alg !== 'EdDSA') return null;
    const key: KeyObject = createPublicKey({ key: jwk, format: 'jwk' });
    const ok = verify(
      null,
      Buffer.from(`${head}.${body}`),
      key,
      Buffer.from(signature, 'base64url'),
    );
    if (!ok) return null;
    return { header, payload: JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) };
  } catch {
    return null;
  }
}

/**
 * The offer: x402's members (what is paid, to whom, for which resource) and
 * the terms the call is offered on, by their hash. Nothing in it changes
 * between two requests for the same call at the same price, so the gateway
 * signs the same offer again and remembers none.
 */
export function offer(
  signer: Signer,
  o: {
    resourceUrl: string;
    scheme: string;
    network: string;
    asset: string;
    payTo: string;
    amount: string;
    termsId: string;
    termsHash: string;
  },
): Signed {
  return signer.sign({ version: 1, ...o });
}

/**
 * The receipt: x402's members, and what ties the payment to the call. `nonce`
 * is the one the payer signed and the chain records as spent; with
 * `termsHash` and `operationKey` anyone can recompute it (`boundNonce`) and
 * see that the payer signed for these terms. `resultHash` is what was given.
 */
export function receipt(
  signer: Signer,
  r: {
    network: string;
    resourceUrl: string;
    payer: string;
    issuedAt: number;
    transaction: string;
    termsId: string;
    termsHash: string;
    operationKey: string;
    nonce: string;
    bound: boolean;
    amount: string;
    asset: string;
    /**
     * Null when the answer is text no hash can name. The call ran and is
     * paid for, so the receipt is still signed: it says `unattested` and
     * names no answer. A missing hash alone would read as a format error.
     */
    resultHash: string | null;
  },
): Signed {
  const { resultHash, ...rest } = r;
  return signer.sign({
    version: 2,
    ...rest,
    ...(resultHash ? { resultHash } : { unattested: 'result_not_hashable' }),
  });
}

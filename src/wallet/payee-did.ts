import { getAddress, isAddress } from 'viem';
import { callSeller, checkSellerUrl } from './x402-client';

/**
 * Whose address is this? When an agent is paid, the terms name an address
 * (`payTo`) and nothing in x402 says it is that agent's: anyone who can
 * answer for the agent's URL can name any address. The agent's DID document
 * is the one thing its key holder controls, so that is where a payer looks.
 *
 * An agent lists its payment addresses in its DID document, in a service
 * entry of type `PaymentAddresses`: either the list itself, or a URL that
 * answers with it. Only did:web is resolved here.
 *
 * Every URL comes from somebody else (the DID names a host, the document
 * names an endpoint), so each goes through the same checks as a seller's URL:
 * https, a public address, pinned at connect, no redirects followed.
 */

export const PAYMENT_ADDRESSES = 'PaymentAddresses';

export interface PaymentAddress {
  /** CAIP-2, e.g. `eip155:8453`. */
  network: string;
  /** CAIP-19 of the asset taken there, when the agent says. */
  asset?: string;
  address: string;
}

export class PayeeDidError extends Error {}

/** did:web → the URL of its document (W3C did:web method). */
export function didWebUrl(did: string): string {
  const parts = did.split(':');
  if (parts.length < 3 || parts[0] !== 'did' || parts[1] !== 'web' || parts.some((p) => !p)) {
    throw new PayeeDidError('Only did:web can be checked');
  }
  if (did.length > 500 || !/^[A-Za-z0-9._:%-]+$/.test(did)) {
    throw new PayeeDidError('Not a did:web identifier');
  }
  let host: string;
  let path: string[];
  try {
    host = decodeURIComponent(parts[2]!);
    path = parts.slice(3).map((p) => decodeURIComponent(p));
  } catch {
    throw new PayeeDidError('Not a did:web identifier');
  }
  if (!/^[A-Za-z0-9.-]+(:\d{1,5})?$/.test(host) || path.some((p) => /[/?#\\]|^\.\.?$/.test(p))) {
    throw new PayeeDidError('Not a did:web identifier');
  }
  return path.length
    ? `https://${host}/${path.map(encodeURIComponent).join('/')}/did.json`
    : `https://${host}/.well-known/did.json`;
}

function list(value: unknown): PaymentAddress[] {
  const items = Array.isArray(value) ? value : (value as any)?.addresses;
  if (!Array.isArray(items)) return [];
  const out: PaymentAddress[] = [];
  for (const item of items.slice(0, 50)) {
    if (!item || typeof item !== 'object') continue;
    const { network, asset, address } = item as Record<string, unknown>;
    if (typeof network !== 'string' || typeof address !== 'string') continue;
    out.push({ network, address, ...(typeof asset === 'string' ? { asset } : {}) });
  }
  return out;
}

async function getJson(raw: string): Promise<any> {
  const url = await checkSellerUrl(raw).catch((e: Error) => {
    throw new PayeeDidError(e.message);
  });
  const response = await callSeller(url, {
    method: 'GET',
    headers: { Accept: 'application/json' },
  }).catch((e: Error) => {
    throw new PayeeDidError(`${url.host} did not answer: ${e.message}`);
  });
  if (response.status !== 200 || response.truncated) {
    throw new PayeeDidError(`${url.host} answered ${response.status}`);
  }
  try {
    return JSON.parse(response.body);
  } catch {
    throw new PayeeDidError(`${url.host} did not answer with JSON`);
  }
}

/** How many `PaymentAddresses` endpoints of one DID document are fetched. */
export const MAX_ENDPOINTS = 2;
/** How long the whole check of one DID may take. */
export const CHECK_DEADLINE_MS = 15_000;

/** The payment addresses a DID's holder published. Empty when it published none. */
export async function paymentAddresses(
  did: string,
  fetchJson: (url: string) => Promise<any> = getJson,
): Promise<PaymentAddress[]> {
  // The document and its endpoints are another party's, and billing fetches
  // them from its own servers: one deadline for the whole check, and a few
  // endpoints at most, so a document cannot make billing hold a request for
  // minutes or call twenty hosts of its choosing.
  const deadline = Date.now() + CHECK_DEADLINE_MS;
  const within = <T>(work: Promise<T>): Promise<T> => {
    let timer: NodeJS.Timeout;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new PayeeDidError('The DID took too long to answer')),
        Math.max(deadline - Date.now(), 0),
      );
    });
    return Promise.race([work, late]).finally(() => clearTimeout(timer));
  };
  const document = await within(fetchJson(didWebUrl(did)));
  if (document?.id !== did) throw new PayeeDidError('The DID document is for another identifier');
  const services = Array.isArray(document.service) ? document.service : [];
  const out: PaymentAddress[] = [];
  let fetched = 0;
  for (const service of services.slice(0, 20)) {
    if (service?.type !== PAYMENT_ADDRESSES) continue;
    const endpoint = service.serviceEndpoint;
    if (typeof endpoint === 'string') {
      if (++fetched > MAX_ENDPOINTS) break;
      const answer = await within(fetchJson(endpoint));
      // The list must say whose it is: an endpoint cannot vouch for another DID.
      if (answer?.did !== did) throw new PayeeDidError('The address list is for another DID');
      out.push(...list(answer));
    } else {
      out.push(...list(endpoint));
    }
  }
  return out;
}

/**
 * Is `payTo` one of the addresses `did` published on `network`? Throws
 * {@link PayeeDidError} when the DID cannot be read, false when it can and
 * the address is not there.
 */
export async function isPayeeOf(
  did: string,
  payTo: string,
  network: string,
  fetchJson?: (url: string) => Promise<any>,
): Promise<boolean> {
  if (!isAddress(payTo, { strict: false })) return false;
  const wanted = getAddress(payTo);
  const addresses = await paymentAddresses(did, fetchJson);
  return addresses.some(
    (a) =>
      a.network === network &&
      isAddress(a.address, { strict: false }) &&
      getAddress(a.address) === wanted,
  );
}

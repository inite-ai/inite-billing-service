import { createHash, createHmac, hkdfSync, randomBytes, scrypt } from 'node:crypto';
import { isIP } from 'node:net';

const INFO = 'inite-billing:security-events:identifier-hash:v1';

/**
 * The key identifiers are hashed under. Until the application configures it
 * (SecurityEventsService, at start) it is random per process: a test still
 * gets stable hashes within its run, and nothing is hashed without a key.
 */
let key: Buffer = randomBytes(32);

/**
 * Derive the key from a secret this installation already has (HKDF-SHA256
 * with a label of its own, so the result is of no use where the secret is).
 * Every instance derives the same key; replacing the secret starts a new
 * series of hashes.
 */
export function configureIdentifierHashKey(secret: string): void {
  key = Buffer.from(hkdfSync('sha256', secret, Buffer.alloc(0), INFO, 32));
}

/** A keyed hash (HMAC-SHA256) of an identifier, as hex. Of no use without the key. */
export function identifierHash(value: string): string {
  return createHmac('sha256', key).update(value).digest('hex');
}

/**
 * What an event says of a presented API key: 12 hex characters derived from
 * it with scrypt, salted with the installation's key. The same wrong key
 * repeats as the same reference; the key cannot be read from it, and it
 * cannot be tested against it without the salt. Computed only for a key that
 * was not accepted, at a low cost (about a millisecond), on at most 256
 * characters of what was presented.
 */
export function serviceKeyRef(apiKey: unknown): Promise<string> {
  const presented = String(apiKey).slice(0, 256);
  return new Promise((resolve, reject) => {
    scrypt(presented, key, 6, { N: 1024, r: 8, p: 1 }, (error, derived) =>
      error ? reject(error) : resolve(derived.toString('hex')),
    );
  });
}

const EMAIL = /[A-Z0-9._%+-]+@([A-Z0-9-]+(?:\.[A-Z0-9-]+)+)/gi;
/** Three base64url parts starting with a JSON object: a signed token. */
const JWT = /eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*/g;
/** A service API key (`sk_` and 48 hex) or a provider's key of the same shape. */
const API_KEY = /\b(?:sk|pk|rk|whsec)_[A-Za-z0-9_-]{16,}/g;
/** Keys whose value authenticates somebody. They are dropped, whatever they hold. */
const SECRET_KEY =
  /token|secret|password|passwd|cookie|authorization|signature|credential|private|api_?key|session_?id|^(code|otp|pin|sid|jwt|proof)$/i;
const MAX_TEXT = 200;
const MAX_ITEMS = 50;
const MAX_DEPTH = 3;

/** The user agent is kept as a hash: enough to tell two clients apart, not to read. */
export function userAgentHash(userAgent: string | null | undefined): string | null {
  return userAgent ? createHash('sha256').update(userAgent).digest('hex').slice(0, 16) : null;
}

/**
 * Text as it may be stored: no control characters (a value cannot forge a
 * second log line), no e-mail address, no signed token, no API key, and a
 * bounded length.
 */
export function scrubText(text: string): string {
  return text
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ')
    .replace(JWT, '[redacted]')
    .replace(API_KEY, '[redacted]')
    .replace(
      EMAIL,
      (address: string, domain: string) =>
        `${identifierHash(`email:${address.toLowerCase()}`).slice(0, 16)}@${domain.toLowerCase()}`,
    )
    .slice(0, MAX_TEXT);
}

/** A column value: scrubbed text, or null for anything that is not text. */
export function scrubColumn(value: unknown): string | null {
  return typeof value === 'string' && value ? scrubText(value) : null;
}

function scrubValue(value: unknown, depth: number): unknown {
  if (typeof value === 'string') return scrubText(value);
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value;
  if (value instanceof Date) return value.toISOString();
  if (depth >= MAX_DEPTH) return undefined;
  if (Array.isArray(value)) {
    return value
      .slice(0, MAX_ITEMS)
      .map((item) => scrubValue(item, depth + 1))
      .filter((item) => item !== undefined);
  }
  if (typeof value === 'object') return scrubObject(value as Record<string, unknown>, depth + 1);
  return undefined;
}

function scrubObject(source: Record<string, unknown>, depth: number): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(source).slice(0, MAX_ITEMS)) {
    if (/^e-?mail$/i.test(name)) {
      if (typeof value === 'string') out.emailHash = identifierHash(`email:${value.toLowerCase()}`);
      continue;
    }
    // A count or a flag under such a name (`secretsRotated: 3`) is not a secret.
    if (SECRET_KEY.test(name) && typeof value !== 'number' && typeof value !== 'boolean') continue;
    const clean = scrubValue(value, depth);
    if (clean !== undefined) out[scrubText(name)] = clean;
  }
  return out;
}

/**
 * The details of an event as they are written. The catalogue's types keep a
 * caller from passing a secret; this is the second line, for a value that
 * came from a request: members whose name says secret are dropped, an address
 * becomes a hash, a token or key is redacted, and everything is bounded.
 */
export function scrubDetails(
  details: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null {
  if (!details) return null;
  const clean = scrubObject(details, 0);
  return Object.keys(clean).length > 0 ? clean : null;
}

/** An address as it is stored: plain IPv4 or IPv6, or null for anything else. */
export function normalizeIp(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const ip = raw
    .trim()
    .replace(/^::ffff:/i, '')
    .split('%')[0]
    .toLowerCase();
  return isIP(ip) ? ip : null;
}

/** The first four 16-bit groups of an IPv6 address (`::` expanded). */
function v6Prefix(ip: string): string {
  const [head, tail = ''] = ip.split('::');
  const left = head ? head.split(':') : [];
  const right = ip.includes('::') && tail ? tail.split(':') : [];
  const zeros = Array.from({ length: Math.max(0, 8 - left.length - right.length) }, () => '0');
  return [...left, ...zeros, ...right]
    .slice(0, 4)
    .map((group) => (parseInt(group, 16) || 0).toString(16))
    .join(':');
}

/** The network an address is counted in: its /24 for IPv4, its /64 for IPv6. */
export function subnetOf(raw: string | null | undefined): string | null {
  const ip = normalizeIp(raw);
  if (!ip) return null;
  if (isIP(ip) === 4) return `${ip.split('.').slice(0, 3).join('.')}.0/24`;
  return `${v6Prefix(ip)}::/64`;
}

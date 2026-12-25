import { PrismaService } from '../../common/services/prisma.service';
import { CHAINS, CHAIN_IDS, ChainId, EVM_WALLET_KEY, isEvm, isValidAddress } from './chains';

export const CRYPTO_PROVIDER_CODE = 'CRYPTO';

export const DEFAULT_EXPIRY_MINUTES = 60;
/**
 * How long after an invoice's deadline a payment is still recognised.
 *
 * The deadline is for the customer's sake — a price shown for a limited time.
 * Money that arrives an hour late is still the customer's money, and a
 * blockchain transfer cannot be declined; turning it away would only move the
 * problem to a support ticket. So the amount stays reserved, and a transfer to
 * it still settles the order, for this long after the timer runs out.
 */
export const DEFAULT_LATE_GRACE_HOURS = 24;

/**
 * The hosts a node address (an EVM network's RPC override, the Solana RPC)
 * may point at, until the admin sets a list of their own (`rpcAllowedHosts`).
 *
 * Billing believes what the node says: that a transfer reached the wallet,
 * what a balance is, that a settlement landed. And every poll is a request
 * from inside the deployment to that host. So the address is not free text:
 * it is one of the node providers below, or a host the operator added by
 * name. An entry is an exact host, or `.suffix` for any host under it.
 */
export const DEFAULT_RPC_ALLOWED_HOSTS: readonly string[] = [
  ...new Set(
    CHAIN_IDS.flatMap((chain) =>
      CHAINS[chain].evm ? [new URL(CHAINS[chain].evm.rpcUrl).host] : [],
    ),
  ),
  'api.mainnet-beta.solana.com',
  'mainnet.base.org',
  '.publicnode.com',
  '.alchemy.com',
  '.infura.io',
  '.quiknode.pro',
  '.ankr.com',
  '.drpc.org',
  '.blastapi.io',
  '.helius-rpc.com',
];

export const MAX_RPC_ALLOWED_HOSTS = 50;

/** A host name with at least two labels, or the same with a leading dot. Never an IP address. */
const RPC_HOST_ENTRY =
  /^\.?(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** An allow-list entry in its stored form, or null when it is not a host name. */
export function normalizeRpcHost(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const host = value.trim().toLowerCase();
  return RPC_HOST_ENTRY.test(host) ? host : null;
}

/** The list in force: the stored one when it is a well-formed list, else the default. */
export function rpcAllowedHosts(stored: unknown): string[] {
  if (!Array.isArray(stored)) return [...DEFAULT_RPC_ALLOWED_HOSTS];
  const hosts = stored.map(normalizeRpcHost).filter((host): host is string => host !== null);
  return [...new Set(hosts)].slice(0, MAX_RPC_ALLOWED_HOSTS);
}

/**
 * Whether a node address may be used: https on the default port, no
 * credentials in it, and a host on the list. Anything that does not parse is
 * refused.
 */
export function rpcUrlAllowed(url: unknown, hosts: readonly string[]): boolean {
  if (typeof url !== 'string' || !/^https:\/\/\S+$/.test(url)) return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return false;
  if (parsed.port && parsed.port !== '443') return false;
  const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
  return hosts.some((entry) =>
    entry.startsWith('.') ? host.endsWith(entry) && host.length > entry.length : host === entry,
  );
}

/** x402 settlement through Turnkey. Not secrets: the key is billing's own (RelayerKeys). */
export interface X402Settings {
  /** Turnkey organization the fee wallet is in. */
  organizationId?: string;
  /** The Turnkey wallet account that pays network fees. */
  relayerAddress?: string;
  /** The Turnkey API user the policy is written for — only to fill the policy in for the admin. */
  turnkeyUserId?: string;
  /**
   * Where x402 payments for single MCP tool calls land. Never one of the
   * rail's `wallets`: a transfer into those is matched to an open invoice by
   * its amount, so a tool call paid there could settle somebody's order.
   */
  callsAddress?: string;
}

export interface CryptoSettings {
  isActive: boolean;
  wallets: Partial<Record<ChainId, string>>;
  expiryMinutes: number;
  lateGraceHours: number;
  etherscanApiKey?: string;
  trongridApiKey?: string;
  toncenterApiKey?: string;
  solanaRpcUrl?: string;
  /** Shared secret for an external indexer posting to /webhooks/crypto. Optional. */
  webhookSecret?: string;
  /**
   * Added to a price converted from another currency, in percent — the
   * spread between the reference rate and what dollars cost the shop, and a
   * cushion for the rate moving while the invoice is open. Never applied to a
   * dollar price.
   */
  fxMarkupPercent: number;
  /** Admin-pinned rates, units of the currency per US dollar. Win over any source. */
  fixedRates: Record<string, string>;
  /** Per-network RPC overrides for the EVM watcher (https, a host on `rpcAllowedHosts`). */
  rpcUrls: Partial<Record<ChainId, string>>;
  /** The hosts a node address may point at (DEFAULT_RPC_ALLOWED_HOSTS unless set). */
  rpcAllowedHosts: string[];
  x402: X402Settings;
}

export const MAX_FX_MARKUP_PERCENT = 20;

function positive(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function markup(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 && n <= MAX_FX_MARKUP_PERCENT ? n : 0;
}

/** Only well-formed entries: a three-letter currency and a positive number. */
function fixedRates(value: unknown): Record<string, string> {
  if (!value || typeof value !== 'object') return {};
  const out = new Map<string, string>();
  for (const [currency, rate] of Object.entries(value as Record<string, unknown>)) {
    if (/^[A-Z]{3}$/.test(currency) && /^\d+(\.\d+)?$/.test(String(rate)) && Number(rate) > 0) {
      out.set(currency, String(rate));
    }
  }
  return Object.fromEntries(out);
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/**
 * Read the rail's settings from `PaymentProvider.config`.
 *
 * A wallet that does not parse as an address on its chain is dropped rather
 * than used: an invoice pointing at it would take money nobody can spend.
 * Older configs kept a per-chain `rpcUrl` under `chains.<id>`; Solana's is
 * still honoured from there.
 */
export function parseCryptoSettings(
  provider: { isActive: boolean; config: unknown } | null,
): CryptoSettings | null {
  if (!provider) return null;
  const config = (provider.config as Record<string, any>) || {};
  const wallets: Partial<Record<ChainId, string>> = {};
  // One 0x address is the same wallet on every EVM network, so `wallets.EVM`
  // serves them all; a network's own entry, if set, wins.
  const shared = text(config.wallets?.[EVM_WALLET_KEY]);
  for (const chain of CHAIN_IDS) {
    const address = text(config.wallets?.[chain]) ?? (isEvm(chain) ? shared : undefined);
    if (address && isValidAddress(chain, address)) wallets[chain] = address;
  }
  // A stored node address off the list is dropped, not used: the network then
  // reads from its built-in node, as if no override had been set.
  const allowedHosts = rpcAllowedHosts(config.rpcAllowedHosts);
  const rpcUrls: Partial<Record<ChainId, string>> = {};
  for (const chain of CHAIN_IDS) {
    const url = text(config.rpcUrls?.[chain]);
    if (url && CHAINS[chain].evm && rpcUrlAllowed(url, allowedHosts)) rpcUrls[chain] = url;
  }
  const solanaRpcUrl = text(config.solanaRpcUrl) ?? text(config.chains?.SOL?.rpcUrl);

  return {
    isActive: provider.isActive,
    wallets,
    expiryMinutes: positive(config.expiryMinutes, DEFAULT_EXPIRY_MINUTES),
    lateGraceHours: positive(config.lateGraceHours, DEFAULT_LATE_GRACE_HOURS),
    etherscanApiKey: text(config.etherscanApiKey),
    trongridApiKey: text(config.trongridApiKey),
    toncenterApiKey: text(config.toncenterApiKey),
    solanaRpcUrl: rpcUrlAllowed(solanaRpcUrl, allowedHosts) ? solanaRpcUrl : undefined,
    webhookSecret: text(config.webhookSecret),
    fxMarkupPercent: markup(config.fxMarkupPercent),
    fixedRates: fixedRates(config.fixedRates),
    rpcUrls,
    rpcAllowedHosts: allowedHosts,
    x402: {
      organizationId: text(config.x402?.organizationId),
      relayerAddress:
        text(config.x402?.relayerAddress) &&
        isValidAddress('ETH', text(config.x402?.relayerAddress)!)
          ? text(config.x402?.relayerAddress)
          : undefined,
      turnkeyUserId: text(config.x402?.turnkeyUserId),
      callsAddress: callsAddress(text(config.x402?.callsAddress), wallets),
    },
  };
}

/** A well-formed address that is not a wallet invoices are paid to; anything else is dropped. */
function callsAddress(
  value: string | undefined,
  wallets: Partial<Record<ChainId, string>>,
): string | undefined {
  if (!value || !isValidAddress('ETH', value)) return undefined;
  const taken = Object.values(wallets).some((w) => w?.toLowerCase() === value.toLowerCase());
  return taken ? undefined : value;
}

export async function loadCryptoSettings(prisma: PrismaService): Promise<CryptoSettings | null> {
  const provider = await prisma.paymentProvider.findUnique({
    where: { code: CRYPTO_PROVIDER_CODE },
  });
  return parseCryptoSettings(provider);
}

/**
 * Whether the watcher can see payments on a chain with these settings.
 * Etherscan refuses keyless calls; the others work without a key, slower.
 */
export function watchable(settings: CryptoSettings, chain: ChainId): boolean {
  // Every network is watched through a keyless public API or RPC; Ethereum
  // uses Etherscan instead when a key is set.
  return !!settings.wallets[chain];
}

/**
 * Whether a chain can be offered at checkout: it has a wallet, and something
 * will notice a payment to it — the watcher, or an external indexer.
 * Offering a chain nobody watches would take the customer's money and leave
 * their order open.
 */
export function payable(settings: CryptoSettings, chain: ChainId): boolean {
  if (!settings.wallets[chain]) return false;
  return watchable(settings, chain) || !!settings.webhookSecret;
}

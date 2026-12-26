import { BadRequestException } from '@nestjs/common';
import {
  CHAINS,
  CHAIN_IDS,
  ChainId,
  EVM_CHAIN_IDS,
  EVM_WALLET_KEY,
  STABLECOIN_CURRENCIES,
  isValidAddress,
} from '../adapters/crypto/chains';
import {
  MAX_FX_MARKUP_PERCENT,
  MAX_RPC_ALLOWED_HOSTS,
  normalizeRpcHost,
  parseCryptoSettings,
  rpcAllowedHosts,
  rpcUrlAllowed,
  payable,
} from '../adapters/crypto/crypto-config';

export const SECRET_KEYS = [
  'etherscanApiKey',
  'trongridApiKey',
  'toncenterApiKey',
  'webhookSecret',
] as const;
export type SecretKey = (typeof SECRET_KEYS)[number];

export interface CryptoSettingsUpdate {
  isActive?: boolean;
  wallets?: Partial<Record<ChainId, string | null>>;
  expiryMinutes?: number;
  lateGraceHours?: number;
  etherscanApiKey?: string | null;
  trongridApiKey?: string | null;
  toncenterApiKey?: string | null;
  solanaRpcUrl?: string | null;
  webhookSecret?: string | null;
  fxMarkupPercent?: number;
  /** Units per US dollar; null or '' removes a pinned rate. */
  fixedRates?: Record<string, string | number | null>;
  /** Per-EVM-network RPC override; null removes it. */
  rpcUrls?: Partial<Record<ChainId, string | null>>;
  /** Hosts a node address may point at; null goes back to the built-in list. */
  rpcAllowedHosts?: string[] | null;
  /** x402 through Turnkey; null or '' clears a field. */
  x402?: {
    organizationId?: string | null;
    relayerAddress?: string | null;
    turnkeyUserId?: string | null;
    /** Where x402 payments for MCP tool calls land; not one of `wallets`. */
    callsAddress?: string | null;
  };
}

/**
 * The stored configuration of the crypto rail with an update merged over it,
 * every field checked: a field left out keeps its value, `null` removes it.
 * Throws `BadRequestException` for a value that may not be stored. No
 * database: the caller reads the provider row and writes the result.
 */
export function mergedCryptoConfig(
  provider: { config?: unknown; isActive?: boolean } | null,
  update: CryptoSettingsUpdate,
): Record<string, any> {
  const config = { ...((provider?.config as Record<string, any>) || {}) };
  // Keys come from the list of networks, never from the request: an
  // unknown network is refused, and the stored map is rebuilt rather than
  // written into by a caller-chosen name.
  const requested = update.wallets ?? {};
  // `EVM` is the one address every EVM network shares.
  const walletKeys: string[] = [...CHAIN_IDS, EVM_WALLET_KEY];
  const unknown = Object.keys(requested).filter((key) => !walletKeys.includes(key));
  if (unknown.length) throw new BadRequestException(`Unknown network: ${unknown.join(', ')}`);

  const stored = (config.wallets || {}) as Record<string, unknown>;
  const wallets = new Map<string, string>();
  for (const key of walletKeys) {
    const hasUpdate = Object.prototype.hasOwnProperty.call(requested, key);
    const value = hasUpdate ? (requested as Record<string, unknown>)[key] : stored[key];
    if (value === null || value === undefined || value === '') continue;
    const trimmed = String(value).trim();
    const checkAs: ChainId = key === EVM_WALLET_KEY ? 'ETH' : (key as ChainId);
    if (hasUpdate && !isValidAddress(checkAs, trimmed)) {
      const label = key === EVM_WALLET_KEY ? 'EVM (0x…)' : CHAINS[key as ChainId].name;
      throw new BadRequestException(`${trimmed} is not a valid ${label} address`);
    }
    wallets.set(key, trimmed);
  }
  config.wallets = Object.fromEntries(wallets);

  // The list first: the addresses in this same request are checked against
  // what it will be, and so are the ones already stored.
  if (update.rpcAllowedHosts !== undefined) {
    if (update.rpcAllowedHosts === null) {
      delete config.rpcAllowedHosts;
    } else {
      if (
        !Array.isArray(update.rpcAllowedHosts) ||
        update.rpcAllowedHosts.length > MAX_RPC_ALLOWED_HOSTS
      ) {
        throw new BadRequestException(
          `The allowed node hosts must be a list of at most ${MAX_RPC_ALLOWED_HOSTS} host names`,
        );
      }
      const hosts: string[] = [];
      for (const entry of update.rpcAllowedHosts) {
        const host = normalizeRpcHost(entry);
        if (!host) {
          throw new BadRequestException(
            `${String(entry).slice(0, 100)} is not a host name (use rpc.example.com, or .example.com for every host under it)`,
          );
        }
        hosts.push(host);
      }
      config.rpcAllowedHosts = [...new Set(hosts)];
    }
  }
  const allowedHosts = rpcAllowedHosts(config.rpcAllowedHosts);
  const refuseNode = (label: string) =>
    new BadRequestException(
      `The RPC URL for ${label} must be an https:// address of an allowed node host (${allowedHosts.join(', ')})`,
    );

  if (update.rpcUrls !== undefined || update.rpcAllowedHosts !== undefined) {
    const urls = new Map<string, string>(
      Object.entries((config.rpcUrls as Record<string, string>) || {}).filter(
        ([c, url]) => EVM_CHAIN_IDS.includes(c as ChainId) && rpcUrlAllowed(url, allowedHosts),
      ),
    );
    for (const chain of EVM_CHAIN_IDS) {
      if (!Object.prototype.hasOwnProperty.call(update.rpcUrls ?? {}, chain)) continue;
      const url = update.rpcUrls?.[chain];
      if (url === null || url === '') urls.delete(chain);
      else if (!rpcUrlAllowed(url, allowedHosts)) throw refuseNode(CHAINS[chain].name);
      else urls.set(chain, String(url));
    }
    config.rpcUrls = Object.fromEntries(urls);
  }

  if (update.expiryMinutes !== undefined) {
    if (
      !Number.isInteger(update.expiryMinutes) ||
      update.expiryMinutes < 10 ||
      update.expiryMinutes > 24 * 60
    ) {
      throw new BadRequestException('The payment window must be between 10 minutes and 24 hours');
    }
    config.expiryMinutes = update.expiryMinutes;
  }
  if (update.lateGraceHours !== undefined) {
    if (
      !Number.isInteger(update.lateGraceHours) ||
      update.lateGraceHours < 1 ||
      update.lateGraceHours > 24 * 7
    ) {
      throw new BadRequestException(
        'The grace period for late payments must be between 1 hour and 7 days',
      );
    }
    config.lateGraceHours = update.lateGraceHours;
  }
  if (update.solanaRpcUrl !== undefined) {
    if (update.solanaRpcUrl === null || update.solanaRpcUrl === '') {
      delete config.solanaRpcUrl;
    } else if (!rpcUrlAllowed(update.solanaRpcUrl, allowedHosts)) {
      throw refuseNode(CHAINS.SOL.name);
    } else {
      config.solanaRpcUrl = update.solanaRpcUrl;
    }
  }
  for (const key of SECRET_KEYS) {
    const value = update[key];
    if (value === undefined) continue;
    if (value === null || value === '') delete config[key];
    else config[key] = String(value).trim();
  }

  if (update.fxMarkupPercent !== undefined) {
    const markup = Number(update.fxMarkupPercent);
    if (!Number.isFinite(markup) || markup < 0 || markup > MAX_FX_MARKUP_PERCENT) {
      throw new BadRequestException(`The markup must be between 0 and ${MAX_FX_MARKUP_PERCENT}%`);
    }
    config.fxMarkupPercent = markup;
  }
  if (update.fixedRates !== undefined) {
    const pinned = new Map<string, string>(
      Object.entries((config.fixedRates as Record<string, string>) || {}).filter(([c]) =>
        /^[A-Z]{3}$/.test(c),
      ),
    );
    for (const [raw, rate] of Object.entries(update.fixedRates ?? {})) {
      const currency = raw.toUpperCase();
      if (!/^[A-Z]{3}$/.test(currency)) {
        throw new BadRequestException(`${raw} is not a currency code`);
      }
      if (STABLECOIN_CURRENCIES.has(currency)) {
        throw new BadRequestException(`${currency} is already a dollar; it needs no rate`);
      }
      if (rate === null || rate === '') {
        pinned.delete(currency);
        continue;
      }
      const text = String(rate).trim().replace(',', '.');
      if (!/^\d+(\.\d+)?$/.test(text) || Number(text) <= 0) {
        throw new BadRequestException(
          `The rate for ${currency} must be a positive number of ${currency} per US dollar`,
        );
      }
      pinned.set(currency, text);
    }
    config.fixedRates = Object.fromEntries(pinned);
  }

  if (update.x402 !== undefined) {
    const x402 = { ...((config.x402 as Record<string, string>) || {}) };
    for (const field of [
      'organizationId',
      'relayerAddress',
      'turnkeyUserId',
      'callsAddress',
    ] as const) {
      if (!Object.prototype.hasOwnProperty.call(update.x402 ?? {}, field)) continue;
      const value = update.x402?.[field];
      if (value === null || value === undefined || String(value).trim() === '') {
        delete x402[field];
        continue;
      }
      const trimmed = String(value).trim();
      const isAddress = field === 'relayerAddress' || field === 'callsAddress';
      if (isAddress && !isValidAddress('ETH', trimmed)) {
        throw new BadRequestException(`${trimmed} is not a valid 0x address`);
      }
      if (!isAddress && !/^[A-Za-z0-9-]{1,100}$/.test(trimmed)) {
        throw new BadRequestException(
          `The Turnkey ${field === 'organizationId' ? 'organization' : 'user'} id looks wrong`,
        );
      }
      x402[field] = trimmed;
    }
    config.x402 = x402;
  }

  const next = parseCryptoSettings({ isActive: true, config })!;
  if (
    (config.x402 as Record<string, string> | undefined)?.callsAddress &&
    !next.x402.callsAddress
  ) {
    // The rail matches a transfer into a receiving wallet to an open invoice
    // by its amount: a tool call paid there could settle somebody's order.
    throw new BadRequestException(
      'The address for MCP tool calls must not be a wallet invoices are paid to',
    );
  }
  const willBeActive = update.isActive ?? provider?.isActive ?? false;
  if (willBeActive && !CHAIN_IDS.some((chain) => payable(next, chain))) {
    throw new BadRequestException(
      'Add at least one wallet the rail can watch before turning crypto payments on ',
    );
  }

  return config;
}

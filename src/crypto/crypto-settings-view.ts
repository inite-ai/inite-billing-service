import { PaymentProvider } from '@prisma/client';
import { PrismaService } from '../common/services/prisma.service';
import { CryptoAdapter } from '../adapters/crypto/crypto.adapter';
import {
  CHAINS,
  CHAIN_IDS,
  EVM_WALLET_KEY,
  STABLECOIN_CURRENCIES,
  isEvm,
  isValidAddress,
} from '../adapters/crypto/chains';
import {
  CryptoSettings,
  parseCryptoSettings,
  payable,
  watchable,
} from '../adapters/crypto/crypto-config';
import { LIVE_INVOICE_STATUSES } from '../adapters/crypto/crypto-ledger';
import { CryptoWatcherScheduler } from '../workers/crypto-watcher.scheduler';
import { RelayerKeys } from '../adapters/crypto/x402/relayer-key';
import { relayerSigner } from '../adapters/crypto/x402/signer';
import { turnkeyPolicy, turnkeyUptoPolicy, walletsPolicy } from '../adapters/crypto/x402/policy';
import { baseClient } from '../adapters/crypto/x402/relayer';
import { SECRET_KEYS, SecretKey } from './crypto-settings-update';

function mask(value: unknown): string | null {
  if (typeof value !== 'string' || !value) return null;
  return value.length > 4 ? `••••${value.slice(-4)}` : '••••';
}

/**
 * The settings page of the crypto rail as it is read: the stored settings
 * with secrets masked, the state of each network, the rates checkout would
 * use and the Turnkey side of x402. Reads only.
 *
 * Built by `CryptoAdminService`, which hands it its own way to the provider
 * row and to the adapter.
 */
export class CryptoSettingsView {
  constructor(
    private readonly prisma: PrismaService,
    private readonly keys: RelayerKeys,
    private readonly watcher: CryptoWatcherScheduler,
    private readonly source: {
      provider: () => Promise<PaymentProvider | null>;
      adapter: () => CryptoAdapter;
    },
  ) {}

  /**
   * Everything the settings page shows. Wallet addresses are public and shown
   * in full; API keys and the webhook secret only as their last characters.
   */
  async getSettings() {
    const provider = await this.source.provider();
    const config = ((provider?.config as Record<string, any>) || {}) as Record<string, any>;
    const settings =
      parseCryptoSettings(provider) ?? parseCryptoSettings({ isActive: false, config: {} })!;

    const [liveInvoices, unmatchedTransfers] = await Promise.all([
      this.prisma.cryptoInvoice.count({ where: { status: { in: LIVE_INVOICE_STATUSES } } }),
      this.prisma.cryptoTransfer.count({ where: { status: 'unmatched' } }),
    ]);
    const polls = new Map(this.watcher.lastStatus().map((s) => [s.chain, s]));

    return {
      provider: provider
        ? { id: provider.id, isActive: provider.isActive, exists: true }
        : { id: null, isActive: false, exists: false },
      expiryMinutes: settings.expiryMinutes,
      lateGraceHours: settings.lateGraceHours,
      solanaRpcUrl: settings.solanaRpcUrl ?? null,
      secrets: Object.fromEntries(SECRET_KEYS.map((key) => [key, mask(config[key])])) as Record<
        SecretKey,
        string | null
      >,
      chains: CHAIN_IDS.map((chain) => {
        const stored = typeof config.wallets?.[chain] === 'string' ? config.wallets[chain] : null;
        return {
          chain,
          evm: isEvm(chain),
          // What this network actually uses — its own address, or the shared EVM one.
          effectiveWallet: settings.wallets[chain] ?? null,
          name: CHAINS[chain].name,
          network: CHAINS[chain].network,
          tokens: Object.keys(CHAINS[chain].tokens),
          confirmations: CHAINS[chain].confirmations,
          wallet: stored,
          walletValid: stored ? isValidAddress(chain, stored) : null,
          watchable: watchable(settings, chain),
          payable: payable(settings, chain),
          poll: polls.get(chain) ?? null,
        };
      }),
      evmWallet:
        typeof config.wallets?.[EVM_WALLET_KEY] === 'string'
          ? config.wallets[EVM_WALLET_KEY]
          : null,
      rpcUrls: settings.rpcUrls,
      rpcAllowedHosts: settings.rpcAllowedHosts,
      liveInvoices,
      unmatchedTransfers,
      fx: await this.fxOverview(settings),
      x402: await this.x402Overview(settings),
    };
  }

  /**
   * Turnkey as the settings page shows it: the fields, the public half of
   * billing's own key, what is still missing, the two policies to paste into
   * Turnkey filled in (relaying for x402 and withdrawals, opening INITE
   * wallets), the fee wallet's balance and how many wallets are open. The
   * private key is never part of it.
   */
  private async x402Overview(settings: CryptoSettings) {
    const key = await this.keys.current();
    const wallet = settings.wallets.BASE ?? null;
    const { organizationId, relayerAddress, turnkeyUserId, callsAddress } = settings.x402;
    const missing = [
      ...(!settings.isActive ? ['railOff'] : []),
      ...(!wallet ? ['wallet'] : []),
      ...(!organizationId ? ['organizationId'] : []),
      ...(!relayerAddress ? ['relayerAddress'] : []),
      ...(!key ? ['key'] : []),
    ];
    let relayerBalanceWei: string | null = null;
    if (relayerAddress) {
      relayerBalanceWei = await baseClient(settings.rpcUrls.BASE)
        .getBalance({ address: relayerAddress as `0x${string}` })
        .then((b) => b.toString())
        .catch(() => null);
    }
    return {
      organizationId: organizationId ?? null,
      relayerAddress: relayerAddress ?? null,
      turnkeyUserId: turnkeyUserId ?? null,
      callsAddress: callsAddress ?? null,
      apiPublicKey: key?.publicKey ?? null,
      wallet,
      ready: missing.length === 0 && !!relayerSigner(settings.x402, key),
      missing,
      relayerBalanceWei,
      policy: relayerAddress
        ? JSON.stringify(turnkeyPolicy({ turnkeyUserId, relayerAddress }), null, 2)
        : null,
      // Only for x402's `upto` scheme (MCP_X402_UPTO_ENABLED): one more policy.
      uptoPolicy: relayerAddress
        ? JSON.stringify(turnkeyUptoPolicy({ turnkeyUserId, relayerAddress }), null, 2)
        : null,
      // The same API user opens people's INITE wallets: one Turnkey user, two policies.
      walletsPolicy: JSON.stringify(walletsPolicy({ turnkeyUserId }), null, 2),
      wallets: await this.prisma.wallet.count(),
    };
  }

  /**
   * The rates checkout would use right now, for every currency something is
   * priced in (and every pinned one) — so an admin sees what a 9 000 ₽
   * product will actually cost in USDT before a customer does.
   */
  private async fxOverview(settings: CryptoSettings) {
    const priced = await this.prisma.price.findMany({
      where: { isActive: true },
      select: { currency: true },
      distinct: ['currency'],
    });
    const currencies = [
      ...new Set([
        ...priced.map((p) => p.currency.toUpperCase()),
        ...Object.keys(settings.fixedRates),
      ]),
    ]
      .filter((c) => !STABLECOIN_CURRENCIES.has(c))
      .sort();

    const adapter = this.source.adapter();
    const rates = [];
    for (const currency of currencies) {
      const quote = await adapter.fx.quote(currency, settings).catch(() => null);
      const stored = await this.prisma.fxRate.findUnique({ where: { currency } });
      rates.push({
        currency,
        perUsd: quote?.perUsd.toString() ?? null,
        source: quote?.source ?? null,
        publishedAt: quote?.publishedAt ?? null,
        fetchedAt: stored?.fetchedAt ?? null,
        pinned: settings.fixedRates[currency] ?? null,
        available: !!quote,
      });
    }
    return { markupPercent: settings.fxMarkupPercent, fixedRates: settings.fixedRates, rates };
  }
}

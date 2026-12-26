import { RAILS } from '../../common/connectors/rail';
import { PrismaService } from '../../common/services/prisma.service';

export interface HodleProviderConfig {
  apiBaseUrl: string;
  apiKey: string;
  /** The asset a paid PIX is converted into: BRS (Hodle's digital real, kept on the account) by default. */
  asset: string;
  network?: string;
  /** Destination for assets that need one (USDT/USDC); omitted for BRS. */
  address?: string;
}

/** The only currency a PIX is in. */
export const HODLE_CURRENCIES = ['BRL'];

/**
 * Deposits that top up a person's INITE wallet carry this externalId prefix.
 * They are not sales: the USDC goes to the person's own address, so their
 * webhooks are only recorded.
 */
export const HODLE_WALLET_TOPUP_PREFIX = 'wallet-';

const ALLOWED_HOSTS = ['api.hodle.com.br', 'sandbox-api.hodle.com.br'];
const FETCH_TIMEOUT_MS = 20_000;

/**
 * Hodle's HTTP API as this service calls it: the HODLE provider row, checked
 * against Hodle's own hosts, and the authenticated request.
 */
export class HodleApi {
  constructor(private readonly prisma: PrismaService) {}

  async getConfig(): Promise<HodleProviderConfig> {
    const provider = await this.prisma.paymentProvider.findUnique({
      where: { code: RAILS.HODLE },
    });
    if (!provider || !provider.isActive) {
      throw new Error('HODLE payment provider is not configured or inactive');
    }
    const config = (provider.config as Record<string, any>) || {};
    const url = new URL(config.apiBaseUrl || 'https://api.hodle.com.br');
    // SSRF protection: only Hodle's own hosts.
    if (!ALLOWED_HOSTS.includes(url.hostname)) {
      throw new Error(`HODLE adapter: untrusted API host: ${url.hostname}`);
    }
    return {
      apiBaseUrl: url.origin,
      apiKey: config.apiKey || '',
      asset: String(config.asset || 'BRS').toUpperCase(),
      network: config.network ? String(config.network) : undefined,
      address: config.address ? String(config.address) : undefined,
    };
  }

  async call(
    config: HodleProviderConfig,
    path: string,
    init: { method?: string; body?: unknown } = {},
  ): Promise<any> {
    if (!config.apiKey) throw new Error('HODLE adapter: no API key configured');
    const response = await fetch(`${config.apiBaseUrl}${path}`, {
      method: init.method ?? 'GET',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${config.apiKey}`,
        ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      let message = text;
      try {
        const parsed = JSON.parse(text);
        message = [parsed.errorCode, parsed.error].filter(Boolean).join(': ') || text;
      } catch {
        // not JSON; keep the text
      }
      const error = new Error(`Hodle ${response.status}: ${message}`) as Error & {
        status?: number;
      };
      error.status = response.status;
      throw error;
    }
    return response.json();
  }
}

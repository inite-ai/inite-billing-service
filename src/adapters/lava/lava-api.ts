import { IntentStatusResult } from '../../common/interfaces/payment-rail-adapter.interface';
import { PrismaService } from '../../common/services/prisma.service';

/*
 * lava.top as this service calls it: the provider's settings, the tables that
 * translate between its vocabulary and ours (currencies, payment methods,
 * subscription periods, contract states), and the HTTP client.
 */

export interface LavaProviderConfig {
  apiBaseUrl: string;
  apiKey: string;
  /**
   * An offer on lava.top with a dynamic price, used for any price that has no
   * offer of its own: the amount is sent with each invoice.
   */
  defaultOfferId?: string;
  /**
   * Currencies lava.top does not take that an admin has ticked on the provider:
   * a price in one of them is charged in dollars at the current rate.
   */
  convertFrom: string[];
  /** Added to the converted amount, in percent (0–20), to cover the spread. */
  fxMarkupPercent: number;
}

/** What a converted price is charged in. */
export const CONVERT_TO = 'USD';
const MAX_FX_MARKUP_PERCENT = 20;

/** The currencies lava.top invoices in. */
export const LAVA_CURRENCIES = ['RUB', 'USD', 'EUR'];

const ALLOWED_HOSTS = ['gate.lava.top', 'sandbox.lava.top'];
const FETCH_TIMEOUT_MS = 20_000;

/**
 * Payment methods per currency, and the lava.top provider that carries each.
 * Per the API: roubles go through SMART_GLOCAL (card) or PAY2ME (card, СБП);
 * dollars and euros through UNLIMINT (card) or PAYPAL.
 */
export const METHODS: Record<string, Array<{ id: string; provider: string; method?: string }>> = {
  RUB: [
    { id: 'CARD', provider: 'SMART_GLOCAL', method: 'CARD' },
    { id: 'SBP', provider: 'PAY2ME', method: 'SBP' },
  ],
  USD: [
    { id: 'CARD', provider: 'UNLIMINT', method: 'CARD' },
    { id: 'PAYPAL', provider: 'PAYPAL' },
  ],
  EUR: [
    { id: 'CARD', provider: 'UNLIMINT', method: 'CARD' },
    { id: 'PAYPAL', provider: 'PAYPAL' },
  ],
};

/** Our price interval → lava.top periodicity. */
export const PERIODICITY: Record<string, string> = {
  month: 'MONTHLY',
  quarter: 'PERIOD_90_DAYS',
  '3months': 'PERIOD_90_DAYS',
  half_year: 'PERIOD_180_DAYS',
  '6months': 'PERIOD_180_DAYS',
  year: 'PERIOD_YEAR',
};

/**
 * lava.top contract state → our intent status.
 *
 * The invoice endpoint reports `NEW / IN_PROGRESS / COMPLETED / FAILED`; the
 * webhooks and older endpoints use `completed`, `subscription-active` and so
 * on. Both spellings are normalised to one — the adapter used to map only the
 * lower-case ones, so the status it actually fetched, `COMPLETED`, matched
 * nothing and every paid order stayed unpaid.
 */
export const STATUS: Record<string, IntentStatusResult['status']> = {
  new: 'created',
  'in-progress': 'opened',
  completed: 'paid',
  failed: 'failed',
  cancelled: 'failed',
  'subscription-active': 'paid',
  'subscription-expired': 'expired',
  'subscription-cancelled': 'paid',
  'subscription-failed': 'failed',
};

export function normaliseStatus(raw: unknown): string {
  return String(raw ?? '')
    .toLowerCase()
    .replace(/_/g, '-');
}

/** Reads the LAVA provider row and calls gate.lava.top with its key. */
export class LavaApi {
  constructor(private readonly prisma: PrismaService) {}

  async getConfig(): Promise<LavaProviderConfig> {
    const provider = await this.prisma.paymentProvider.findUnique({
      where: { code: 'LAVA' },
    });

    if (!provider || !provider.isActive) {
      throw new Error('LAVA payment provider is not configured or inactive');
    }

    const config = (provider.config as Record<string, any>) || {};
    const apiBaseUrl = config.apiBaseUrl || 'https://gate.lava.top';

    // SSRF protection: only allow known Lava provider hosts
    const url = new URL(apiBaseUrl);
    if (!ALLOWED_HOSTS.includes(url.hostname)) {
      throw new Error(`LAVA adapter: untrusted API host: ${url.hostname}`);
    }

    const markup = Number(config.fxMarkupPercent);
    return {
      apiBaseUrl: url.origin,
      apiKey: config.apiKey || '',
      defaultOfferId:
        typeof config.defaultOfferId === 'string' ? config.defaultOfferId.trim() : undefined,
      convertFrom: (provider.currencies ?? [])
        .map((c) => String(c).toUpperCase())
        .filter((c) => !LAVA_CURRENCIES.includes(c)),
      fxMarkupPercent:
        Number.isFinite(markup) && markup >= 0 && markup <= MAX_FX_MARKUP_PERCENT ? markup : 0,
    };
  }

  async call(
    config: LavaProviderConfig,
    path: string,
    init: { method?: string; body?: unknown } = {},
  ): Promise<any> {
    if (!config.apiKey) throw new Error('LAVA adapter: no API key configured');
    const response = await fetch(`${config.apiBaseUrl}${path}`, {
      method: init.method ?? 'GET',
      headers: {
        Accept: 'application/json',
        'X-Api-Key': config.apiKey,
        ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      let message = text;
      try {
        message = JSON.parse(text).error || text;
      } catch {
        // not JSON; keep the text
      }
      const error = new Error(`lava.top ${response.status}: ${message}`) as Error & {
        status?: number;
      };
      error.status = response.status;
      throw error;
    }
    return response.status === 204 ? null : response.json();
  }
}

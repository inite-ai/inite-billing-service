import { Logger } from '@nestjs/common';
import { PrismaService } from '../../common/services/prisma.service';

export interface StripeProviderConfig {
  secretKey: string;
  webhookSecret: string;
  apiVersion: string;
}

/** How a part of the adapter calls Stripe: the adapter's own `stripeRequest`. */
export type StripeRequest = (
  ...args: [method: string, path: string, body?: Record<string, any>]
) => Promise<any>;

/**
 * Stripe's HTTP API as this service calls it: the STRIPE provider row, the
 * authenticated request and Stripe's bracketed form encoding.
 */
export class StripeApi {
  private readonly API_BASE = 'https://api.stripe.com';

  constructor(
    private readonly prisma: PrismaService,
    private readonly logger: Logger,
  ) {}

  async getConfig(): Promise<StripeProviderConfig> {
    const provider = await this.prisma.paymentProvider.findUnique({
      where: { code: 'STRIPE' },
    });

    if (!provider || !provider.isActive) {
      throw new Error('STRIPE payment provider is not configured or inactive');
    }

    const config = (provider.config as Record<string, any>) || {};

    return {
      secretKey: config.secretKey || '',
      webhookSecret: config.webhookSecret || '',
      apiVersion: config.apiVersion || '2024-12-18.acacia',
    };
  }

  async stripeRequest(method: string, path: string, body?: Record<string, any>): Promise<any> {
    const { secretKey, apiVersion } = await this.getConfig();

    const headers: Record<string, string> = {
      Authorization: `Bearer ${secretKey}`,
      'Stripe-Version': apiVersion,
    };

    const options: RequestInit = { method, headers };

    if (body) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      options.body = this.encodeFormData(body);
    }

    const response = await fetch(`${this.API_BASE}${path}`, options);

    if (!response.ok) {
      const errorBody = await response.json().catch(() => ({}));
      const errorMsg = errorBody?.error?.message || response.statusText;
      this.logger.error(`Stripe API error: ${response.status} ${errorMsg}`);
      throw new Error(`Stripe API error: ${response.status} — ${errorMsg}`);
    }

    return response.json();
  }

  /**
   * Encode nested object to Stripe's form-data format
   * e.g. { line_items: [{ price_data: { unit_amount: 100 } }] }
   * becomes "line_items[0][price_data][unit_amount]=100"
   */
  private encodeFormData(obj: Record<string, any>, prefix = ''): string {
    const pairs: string[] = [];

    for (const [key, value] of Object.entries(obj)) {
      const fullKey = prefix ? `${prefix}[${key}]` : key;

      if (value === null || value === undefined) continue;

      if (Array.isArray(value)) {
        value.forEach((item, i) => {
          if (typeof item === 'object' && item !== null) {
            pairs.push(this.encodeFormData(item, `${fullKey}[${i}]`));
          } else {
            pairs.push(
              `${encodeURIComponent(`${fullKey}[${i}]`)}=${encodeURIComponent(String(item))}`,
            );
          }
        });
      } else if (typeof value === 'object') {
        pairs.push(this.encodeFormData(value, fullKey));
      } else {
        pairs.push(`${encodeURIComponent(fullKey)}=${encodeURIComponent(String(value))}`);
      }
    }

    return pairs.filter(Boolean).join('&');
  }
}

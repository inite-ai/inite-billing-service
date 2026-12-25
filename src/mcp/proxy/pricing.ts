import { PrismaService } from '../../common/services/prisma.service';
import * as paid from '../paid-calls';

/** Discovery is free. Charging for it breaks every client that connects. */
const FREE_METHODS = new Set([
  'initialize',
  // The 2026-07-28 revision's stateless counterpart of `initialize`.
  'server/discover',
  'notifications/initialized',
  'ping',
  'tools/list',
  'resources/list',
  'prompts/list',
]);

/** What a call to a server costs, as its operator priced it. */
export class Pricing {
  constructor(private readonly prisma: PrismaService) {}

  /** `max` for a server whose prices are ceilings, charged by what its results say was used. */
  basis(server: any): paid.Basis {
    return server.usagePriced && !server.featureCode ? 'max' : 'fixed';
  }

  /** What an answered call is charged: its price, or what the server said it used, if less. */
  used(server: any, body: string, cost: number): number {
    return this.basis(server) === 'max' ? paid.usedCredits(body, cost) : cost;
  }

  isFree(method: string, server: { pricingMode: string }): boolean {
    return server.pricingMode === 'free' || FREE_METHODS.has(method);
  }

  /** What one call of this tool costs; `null` is the server's own price. */
  async costOf(server: any, toolName: string | null): Promise<number> {
    if (server.featureCode) {
      // The feature owns the rate; one call is one unit. Quotas and soft caps
      // that already exist for that feature apply without anything new here.
      const feature = await this.prisma.meteredFeature.findUnique({
        where: { code: server.featureCode },
      });
      return feature ? Math.ceil(Number(feature.creditsPerUnit)) : 0;
    }
    const flat = server.creditsPerCall ?? 0;
    return toolName === null ? flat : this.priceOf(server, toolName, flat);
  }

  /** A tool's own price where the operator set one, else the server's. */
  priceOf(server: any, toolName: string, flat: number): number {
    if (server.featureCode) return flat;
    const prices = server.toolPrices;
    if (!prices || typeof prices !== 'object' || Array.isArray(prices)) return flat;
    if (!Object.prototype.hasOwnProperty.call(prices, toolName)) return flat;
    const price = (prices as Record<string, unknown>)[toolName];
    return typeof price === 'number' && Number.isInteger(price) && price >= 0 ? price : flat;
  }
}

export function toolNameOf(payload: any): string | null {
  return payload?.method === 'tools/call' && typeof payload?.params?.name === 'string'
    ? payload.params.name
    : null;
}

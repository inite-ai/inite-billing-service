import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import * as paid from '../paid-calls';
import * as signed from '../signed-terms';
import { McpX402Calls, Offer, usdcUnit } from '../mcp-x402-calls';
import { gatewayResource } from '../mcp-gateway-resource';

/** What the gateway states and signs about paying a server by x402. */
export class Offers {
  constructor(
    private readonly logger: Logger,
    private readonly config?: ConfigService,
    private readonly x402Calls?: McpX402Calls,
  ) {}

  /** Where a server is called, which is also the name its signatures are under. */
  resourceOf(server: { slug: string }): string {
    return this.config ? gatewayResource(this.config, server.slug) : server.slug;
  }

  /** The key that signs this server's offers and receipts; null where none can be made. */
  signer(server: { id: string; slug: string }): signed.Signer | null {
    if (!this.config) return null;
    try {
      return signed.signerOf(server.id, this.resourceOf(server));
    } catch (error: any) {
      this.logger.warn(`No signing key for ${server.slug}: ${error?.message}`);
      return null;
    }
  }

  /** The terms of paying by x402, with the gateway's signature under them. */
  signedOffer(server: any, stated: paid.Stated, accepts: Record<string, any>): paid.Stated {
    const signer = this.signer(server);
    if (!signer) return stated;
    return {
      ...stated,
      offer: signed.offer(signer, {
        resourceUrl: this.resourceOf(server),
        scheme: String(accepts.scheme),
        network: String(accepts.network),
        asset: String(accepts.asset),
        payTo: String(accepts.payTo),
        amount: String(accepts.amount),
        termsId: stated.terms.termsId,
        termsHash: stated.termsHash,
      }),
    };
  }

  // Keep tariff arithmetic on the seller. Both the catalogue and the
  // authorization challenge use atomic USDC, even for a usage ceiling.
  x402Price(cost: number, offer: Offer): paid.Amount {
    return { amount: (BigInt(cost) * offer.perCredit).toString(), unit: usdcUnit() };
  }

  async x402Offer(server: any): Promise<Offer | null> {
    if (!this.x402Calls) return null;
    return this.x402Calls.offer(server).catch((error: any) => {
      this.logger.warn(`x402 for ${server.slug} is unavailable: ${error?.message}`);
      return null;
    });
  }
}

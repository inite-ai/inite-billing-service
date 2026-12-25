import { Logger } from '@nestjs/common';
import { CreditsService } from '../../credits/credits.service';
import { EntitlementsService } from '../../entitlements/entitlements.service';
import { CheckoutService } from '../../checkout/checkout.service';
import { X402Service } from '../../checkout/x402.service';
import { McpCaller } from '../mcp-tools.service';
import { Pricing, toolNameOf } from './pricing';
import { ProxiedResponse } from './types';

/** Who may make a billable call, and what one who may not is told. */
export class Refusals {
  constructor(
    private readonly credits: CreditsService,
    private readonly entitlements: EntitlementsService,
    private readonly checkout: CheckoutService,
    private readonly pricing: Pricing,
    private readonly logger: Logger,
    private readonly x402?: X402Service,
  ) {}

  /**
   * May this caller make a billable call?
   *
   * A refusal is a JSON-RPC *result* carrying `isError` and, where the operator
   * named a price, a URL to buy at. An agent can read that and do something —
   * show the link, call the checkout tool, ask its user. A JSON-RPC error would
   * only end the turn.
   */
  async authorize(
    server: any,
    caller: McpCaller,
    requestId: unknown,
    payload?: any,
  ): Promise<{ reason: string; response: ProxiedResponse } | null> {
    if (server.pricingMode === 'entitlement') {
      const held = await this.entitlements.getUserEntitlementsByUserId(caller.userId);
      const granted = held.some(
        (e) => e.key === server.requiredEntitlement && e.status === 'active',
      );
      if (granted) return null;
      return {
        reason: `missing entitlement ${server.requiredEntitlement}`,
        response: await this.denial(
          server,
          caller,
          requestId,
          `This server requires "${server.requiredEntitlement}", which this account does not currently hold.`,
        ),
      };
    }

    // per_call: the balance has to cover the next call before we make it.
    const cost = await this.pricing.costOf(server, toolNameOf(payload));
    if (cost <= 0) return null;

    const balance = await this.credits.getBalance(caller.userId, server.serviceId);
    if (balance.balance >= cost) return null;

    return {
      reason: `insufficient credits (${balance.balance} < ${cost})`,
      response: await this.denial(
        server,
        caller,
        requestId,
        `This call costs ${cost} credit(s) and the account has ${balance.balance}.`,
      ),
    };
  }

  /** A refusal the agent can act on, with somewhere to pay when there is one. */
  async denial(
    server: any,
    caller: McpCaller,
    requestId: unknown,
    explanation: string,
  ): Promise<ProxiedResponse> {
    const checkoutUrl = await this.checkoutUrl(server, caller);

    const text = checkoutUrl
      ? `${explanation}\n\nTop up here, then call again: ${checkoutUrl}`
      : explanation;

    return {
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: requestId ?? null,
        result: {
          content: [{ type: 'text', text }],
          isError: true,
          ...(checkoutUrl ? { structuredContent: { payment_required: true, checkoutUrl } } : {}),
        },
      }),
    };
  }

  /**
   * Where to top up, for a host: the checkout page for a person, and the same
   * session's x402 address for a wallet, when the x402 rail is live. The
   * payment buys credits through the checkout like any other; the call is
   * then made again and paid from the balance.
   */
  async topUp(
    server: any,
    caller: McpCaller,
  ): Promise<{ topUpUrl: string | null; x402Url?: string }> {
    const session = await this.openCheckout(server, caller);
    const topUpUrl = session?.checkoutUrl ?? null;
    if (!session || !topUpUrl || !this.x402) return { topUpUrl };
    const sessionId = session.sessionId;
    // The link token is the secret that opens the session; it travels in the
    // page URL's fragment and in the x402 URL's query.
    const token = /#t=([^&]+)/.exec(topUpUrl)?.[1];
    if (!sessionId || !token) return { topUpUrl };
    const live = await this.x402.available().catch(() => false);
    return live
      ? { topUpUrl, x402Url: this.x402.urlFor(sessionId, decodeURIComponent(token)) }
      : { topUpUrl };
  }

  /** Somewhere to pay, when the operator named what to sell. */
  private async checkoutUrl(server: any, caller: McpCaller): Promise<string | null> {
    return (await this.openCheckout(server, caller))?.checkoutUrl ?? null;
  }

  private async openCheckout(
    server: any,
    caller: McpCaller,
  ): Promise<{ sessionId?: string; checkoutUrl: string } | null> {
    if (!server.priceCode) return null;
    try {
      const session = await this.checkout.createSession(
        caller.userId,
        { priceCode: server.priceCode, mode: 'PAYMENT' } as any,
        undefined,
        undefined,
        server.serviceId,
      );
      return session?.checkoutUrl ? session : null;
    } catch (error: any) {
      // A catalogue misconfiguration must not turn a clean "you need to pay"
      // into a 500 the agent cannot interpret.
      this.logger.warn(
        `Could not open a checkout for ${server.slug} (price ${server.priceCode}): ${error.message}`,
      );
      return null;
    }
  }
}

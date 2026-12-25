import { ConfigService } from '@nestjs/config';
import * as paid from '../paid-calls';
import { McpX402Calls } from '../mcp-x402-calls';

/** The gateway's switches, read from the configuration on every call. */
export class GatewaySettings {
  constructor(
    private readonly config?: ConfigService,
    private readonly x402Calls?: McpX402Calls,
  ) {}

  /**
   * The paid-calls extension is answered only where an operator of this
   * service switched it on, and then only to a client that declared it on the
   * request. Off, or undeclared, every path below is the gateway as it was.
   */
  paidCalls(payload: any, server: { pricingMode: string }): boolean {
    return (
      this.config?.get('MCP_PAID_CALLS_ENABLED') === 'true' &&
      server.pricingMode === 'per_call' &&
      paid.declared(payload)
    );
  }

  /**
   * Take the credits before the operator's server is called, and give them
   * back if it fails. Off, the order is check, forward, charge, as before.
   */
  reserves(): boolean {
    return this.config?.get('MCP_RESERVE_BEFORE_CALL') === 'true';
  }

  /**
   * The least time a charged key is remembered, in seconds, as the gateway
   * states it to clients (MCP_KEY_LIFETIME_SECONDS, a day unless set, never
   * under a minute). The ledger itself keeps a key for good.
   */
  keyLifetime(): number {
    const set = Number(this.config?.get('MCP_KEY_LIFETIME_SECONDS'));
    return Number.isInteger(set) && set >= 60 ? set : paid.KEY_LIFETIME_SECONDS;
  }

  lookupEnabled(server: { pricingMode: string }): boolean {
    return (
      server.pricingMode === 'per_call' &&
      !!this.x402Calls &&
      this.config?.get('MCP_PAID_CALLS_ENABLED') === 'true' &&
      this.config.get('MCP_KEEP_ANSWERS_ENABLED') === 'true' &&
      this.config.get('MCP_X402_CALLS_ENABLED') === 'true'
    );
  }

  /** Whether the answer of a charged call is kept for its repeat. */
  keepsAnswers(): boolean {
    return this.config?.get('MCP_KEEP_ANSWERS_ENABLED') === 'true';
  }
}

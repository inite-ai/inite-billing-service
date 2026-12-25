import { Logger } from '@nestjs/common';
import { CreditsService } from '../../credits/credits.service';
import { McpCaller } from '../mcp-tools.service';
import * as paid from '../paid-calls';
import { Pricing } from './pricing';

/** The gateway's two writes to the credit ledger: a hold and a charge. */
export class Ledger {
  constructor(
    private readonly credits: CreditsService,
    private readonly pricing: Pricing,
    private readonly logger: Logger,
  ) {}

  async hold(
    server: any,
    caller: McpCaller,
    key: string,
    cost: number,
    callDigest?: string,
  ): Promise<
    | { ok: true; credits: number; replayed: boolean; earlier?: paid.Earlier }
    | { ok: false; reason: string; pending: boolean; balance: number }
  > {
    const result = await this.credits.consume({
      userId: caller.userId,
      serviceId: server.serviceId,
      ...(server.featureCode ? { featureCode: server.featureCode, units: 1 } : { amount: cost }),
      description: `MCP call to ${server.name}`,
      metadata: {
        via: 'mcp-gateway',
        mcpServerId: server.id,
        slug: server.slug,
        ...(callDigest ? { callDigest } : {}),
      },
      idempotencyKey: key,
      hold: true,
    });
    // The key paid for another call (the ledger compares the terms): to the
    // gateway that is a key already used, as a replay is. Nothing was held.
    if (result.conflict) {
      return { ok: true, credits: 0, replayed: true, earlier: result.earlier };
    }
    if (!result.success) {
      return {
        ok: false,
        reason: result.error ?? 'hold failed',
        pending: result.pending === true,
        balance: result.remainingBalance,
      };
    }
    return {
      ok: true,
      credits: result.creditsCharged ?? cost,
      replayed: result.replayed === true,
      earlier: result.earlier,
    };
  }

  async charge(
    server: any,
    caller: McpCaller,
    cost: number,
    idempotencyKey?: string,
    callDigest?: string,
  ): Promise<{
    ok: boolean;
    credits: number;
    reason?: string;
    replayed?: boolean;
    earlier?: paid.Earlier;
  }> {
    // On a server priced by use, a call that used nothing owes nothing and
    // leaves no charge. Elsewhere the charge is made as it always was.
    if (cost <= 0 && this.pricing.basis(server) === 'max') {
      return { ok: true, credits: 0, replayed: false };
    }
    const result = await this.credits.consume({
      userId: caller.userId,
      serviceId: server.serviceId,
      ...(server.featureCode ? { featureCode: server.featureCode, units: 1 } : { amount: cost }),
      description: `MCP call to ${server.name}`,
      metadata: {
        via: 'mcp-gateway',
        mcpServerId: server.id,
        slug: server.slug,
        ...(callDigest ? { callDigest } : {}),
      },
      ...(idempotencyKey ? { idempotencyKey } : {}),
    });

    // The key was charged for another call: the caller's rule for a replay
    // applies (the answer is withheld), not the one for an unpaid call.
    if (result.conflict) {
      return { ok: true, credits: 0, replayed: true, earlier: result.earlier };
    }
    if (!result.success) {
      // The upstream already answered, so this is revenue lost rather than a
      // customer wronged. It is logged as `unpaid` so an operator can see it.
      this.logger.warn(
        `Unpaid MCP call to ${server.slug} for ${caller.userId}: ${result.error ?? 'charge failed'}`,
      );
      return { ok: false, credits: 0, reason: result.error };
    }

    return {
      ok: true,
      credits: result.creditsCharged ?? cost,
      replayed: result.replayed === true,
      earlier: result.earlier,
    };
  }
}

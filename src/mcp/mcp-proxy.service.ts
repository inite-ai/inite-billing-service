import { randomUUID } from 'node:crypto';
import { Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../common/services/prisma.service';
import { CreditsService } from '../credits/credits.service';
import { EntitlementsService } from '../entitlements/entitlements.service';
import { CheckoutService } from '../checkout/checkout.service';
import { X402Service } from '../checkout/x402.service';
import { McpCaller } from './mcp-tools.service';
import * as paid from './paid-calls';
import { McpX402Calls, X402_PAYMENT, usdcUnit } from './mcp-x402-calls';
import { Answers } from './proxy/answers';
import { CallLog } from './proxy/call-log';
import { Ledger } from './proxy/ledger';
import { Offers } from './proxy/offers';
import { PaidCall } from './proxy/paid-call';
import { Pricing } from './proxy/pricing';
import { Refusals } from './proxy/refusals';
import { GatewaySettings } from './proxy/settings';
import { ProxiedResponse } from './proxy/types';
import { Upstream } from './proxy/upstream';
import { X402Call } from './proxy/x402-call';

export { ProxiedResponse } from './proxy/types';
export { UPSTREAM_TIMEOUT_MS, mcpRequestHeaders } from './proxy/upstream';

/**
 * The billed front door to an operator's MCP server.
 *
 * This class decides which path a call takes and holds the two paths of a
 * client that declared nothing. The parts it is made of are in `proxy/`:
 * what a call costs (`pricing`), the switches (`settings`), what is signed
 * (`offers`), the credit ledger (`ledger`), refusals and where to pay
 * (`refusals`), kept answers and their lookup (`answers`), the call log
 * (`call-log`), the operator's server (`upstream`), and the two paths of a
 * client that speaks paid-calls (`paid-call`, `x402-call`).
 */
@Injectable()
export class McpProxyService {
  private readonly logger = new Logger(McpProxyService.name);
  private readonly settings: GatewaySettings;
  private readonly pricing: Pricing;
  private readonly offers: Offers;
  private readonly ledger: Ledger;
  private readonly refusals: Refusals;
  private readonly answers: Answers;
  private readonly log: CallLog;
  private readonly upstream: Upstream;
  private readonly paidCall: PaidCall;

  constructor(
    private readonly prisma: PrismaService,
    private readonly credits: CreditsService,
    entitlements: EntitlementsService,
    checkout: CheckoutService,
    @Optional() config?: ConfigService,
    @Optional() x402?: X402Service,
    @Optional() x402Calls?: McpX402Calls,
  ) {
    // The parts log under this service's name, as they did when they were its methods.
    this.settings = new GatewaySettings(config, x402Calls);
    this.pricing = new Pricing(prisma);
    this.offers = new Offers(this.logger, config, x402Calls);
    this.ledger = new Ledger(credits, this.pricing, this.logger);
    this.refusals = new Refusals(credits, entitlements, checkout, this.pricing, this.logger, x402);
    this.log = new CallLog(prisma, this.logger);
    this.upstream = new Upstream(this.logger);
    this.answers = new Answers(prisma, this.settings, this.log, this.logger, x402Calls);
    this.paidCall = new PaidCall(
      credits,
      this.settings,
      this.pricing,
      this.offers,
      this.ledger,
      this.refusals,
      this.answers,
      this.log,
      this.upstream,
      new X402Call(this.pricing, this.offers, this.answers, this.log, this.upstream, x402Calls),
      x402Calls,
    );
  }

  /**
   * Answer one call to a proxied server.
   *
   * The order is deliberate. Authorisation happens before the upstream is
   * touched, so a caller who cannot pay never costs the operator a request.
   * The charge happens after the upstream answered, so a customer is not billed
   * for a server that was down. Between those two a burst of concurrent calls
   * can each pass the check and only some of them find credits left — and the
   * ones that do not have already been answered. That direction is chosen: the
   * customer got what they asked for and we failed to collect a few credits,
   * which is better than collecting for work that never happened.
   *
   * With MCP_RESERVE_BEFORE_CALL the credits are held first instead, behind
   * the balance's lock, so a burst cannot outrun the balance; a call whose
   * upstream fails gets its hold back. See `held` below.
   */
  async handle(
    slug: string,
    caller: McpCaller,
    payload: any,
    rawBody: string,
    mcpHeaders: Record<string, string> = {},
  ): Promise<ProxiedResponse> {
    if (!caller.userId) {
      // A service key carries no customer. Every call here is charged to, and
      // logged against, a person — without one a paid call has nobody to bill
      // and a free one leaves no trace. A module acting for its customers has
      // the billing tools at /mcp, where it names who it is acting for.
      return {
        status: 403,
        contentType: 'application/json',
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: payload?.id ?? null,
          error: {
            code: -32001,
            message: 'This gateway bills a person: call it with a user token, not a service key.',
          },
        }),
      };
    }

    // One request per call. A JSON-RPC batch would be priced as one message
    // of no method while the operator's server ran every call in it, and MCP
    // took batches out of its HTTP transport (2025-06-18).
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return {
        status: 400,
        contentType: 'application/json',
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: {
            code: -32600,
            message: 'Invalid Request: send one JSON-RPC message, not a batch.',
          },
        }),
      };
    }

    // A signed x402 payment is for the gateway alone. Whoever holds one can
    // put it on chain, so it is never passed on to the operator's server.
    const meta = payload?.params?._meta;
    if (meta && typeof meta === 'object' && X402_PAYMENT in meta) {
      const { [X402_PAYMENT]: _payment, ...rest } = meta;
      rawBody = JSON.stringify({ ...payload, params: { ...payload.params, _meta: rest } });
    }

    const server = await this.prisma.mcpServer.findFirst({
      where: { slug, isActive: true },
    });
    if (!server) {
      // Same answer for "no such server" and "switched off": which slugs exist
      // is not something an unauthenticated prober gets to enumerate.
      throw new NotFoundException(`No MCP server at ${slug}`);
    }

    const method = typeof payload?.method === 'string' ? payload.method : 'unknown';
    const toolName =
      method === 'tools/call' && typeof payload?.params?.name === 'string'
        ? payload.params.name
        : null;
    const started = Date.now();

    if (method === paid.GET_OUTCOME) return this.answers.lookup(server, caller, payload);
    const speaksPaidCalls = this.settings.paidCalls(payload, server);

    if (this.pricing.isFree(method, server)) {
      const response = await this.upstream.forward(server, rawBody, mcpHeaders);
      await this.log.record(server.id, caller.userId, method, toolName, {
        outcome: response.status < 400 ? 'free' : 'upstream_error',
        latencyMs: Date.now() - started,
      });
      if (speaksPaidCalls && response.status < 400) {
        if (method === 'initialize' || method === 'server/discover') {
          const offer = await this.offers.x402Offer(server);
          response.body = paid.advertise(
            response.body,
            paid.capability({
              x402Unit: offer ? usdcUnit() : null,
              keyLifetime: this.settings.keyLifetime(),
              prepaid: !paid.x402Only(payload),
            }),
            this.settings.lookupEnabled(server),
          );
        }
        if (method === 'tools/list') {
          const flat = await this.pricing.costOf(server, null);
          const direct = paid.x402Only(payload);
          const offer = direct ? await this.offers.x402Offer(server) : null;
          response.body = paid.priceTools(
            response.body,
            (tool) => {
              const cost = tool === null ? flat : this.pricing.priceOf(server, tool, flat);
              if (!direct) return paid.credits(cost);
              if (offer) return this.offers.x402Price(cost, offer);
              // A free tool stays free even when settlement is unavailable.
              return cost === 0 ? { amount: '0', unit: usdcUnit() } : null;
            },
            this.pricing.basis(server),
          );
        }
      }
      return response;
    }

    if (speaksPaidCalls) {
      return this.paidCall.handle(server, caller, payload, rawBody, mcpHeaders, {
        method,
        toolName,
        started,
      });
    }

    const denial = await this.refusals.authorize(server, caller, payload?.id ?? null, payload);
    if (denial) {
      await this.log.record(server.id, caller.userId, method, toolName, {
        outcome: 'denied',
        detail: denial.reason,
        latencyMs: Date.now() - started,
      });
      return denial.response;
    }

    const cost =
      server.pricingMode === 'per_call' ? await this.pricing.costOf(server, toolName) : 0;
    if (this.settings.reserves() && cost > 0) {
      return this.held(server, caller, payload?.id ?? null, rawBody, mcpHeaders, {
        method,
        toolName,
        started,
        cost,
      });
    }

    const response = await this.upstream.forward(server, rawBody, mcpHeaders);
    if (response.status >= 400) {
      await this.log.record(server.id, caller.userId, method, toolName, {
        outcome: 'upstream_error',
        detail: `upstream ${response.status}`,
        latencyMs: Date.now() - started,
      });
      return response;
    }

    const charged = await this.ledger.charge(
      server,
      caller,
      this.pricing.used(server, response.body, cost),
    );
    await this.log.record(server.id, caller.userId, method, toolName, {
      outcome: charged.ok ? 'ok' : 'unpaid',
      creditsCharged: charged.credits,
      detail: charged.ok ? undefined : charged.reason,
      latencyMs: Date.now() - started,
    });

    return response;
  }

  /**
   * One billable call, paid for before it is made.
   *
   * The credits are held behind the balance's row lock, so of twenty calls
   * sent at once by a caller who can pay for two, two reach the operator's
   * server. A call the upstream failed gets its hold back; one it answered
   * turns the hold into the charge. A hold whose process died in between is
   * given back by the sweep (McpHoldsSweeper).
   */
  private async held(
    server: any,
    caller: McpCaller,
    requestId: unknown,
    rawBody: string,
    mcpHeaders: Record<string, string>,
    call: { method: string; toolName: string | null; started: number; cost: number },
  ): Promise<ProxiedResponse> {
    const key = `mcp-hold:${randomUUID()}`;
    const hold = await this.ledger.hold(server, caller, key, call.cost);
    if (!hold.ok) {
      await this.log.record(server.id, caller.userId, call.method, call.toolName, {
        outcome: 'denied',
        detail: hold.reason,
        latencyMs: Date.now() - call.started,
      });
      return this.refusals.denial(
        server,
        caller,
        requestId,
        `This call costs ${call.cost} credit(s) and the account cannot cover it now (${hold.reason}).`,
      );
    }

    const response = await this.upstream.forward(server, rawBody, mcpHeaders);
    if (response.status >= 400) {
      await this.credits.releaseHold({ userId: caller.userId, idempotencyKey: key });
      await this.log.record(server.id, caller.userId, call.method, call.toolName, {
        outcome: 'upstream_error',
        detail: `upstream ${response.status}`,
        latencyMs: Date.now() - call.started,
      });
      return response;
    }

    // False only if the sweep already gave the hold back: the call ran longer
    // than a hold may live. Logged as unpaid, as a lost race used to be.
    const used = Math.min(this.pricing.used(server, response.body, call.cost), hold.credits);
    const settled = await this.credits.settleHold({
      userId: caller.userId,
      idempotencyKey: key,
      ...(used < hold.credits ? { amount: used } : {}),
    });
    await this.log.record(server.id, caller.userId, call.method, call.toolName, {
      outcome: settled ? 'ok' : 'unpaid',
      creditsCharged: settled ? used : 0,
      detail: settled ? undefined : 'hold released before the upstream answered',
      latencyMs: Date.now() - call.started,
    });
    return response;
  }
}

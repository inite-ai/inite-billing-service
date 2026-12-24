import { randomUUID } from 'node:crypto';
import { Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../common/services/prisma.service';
import { CreditsService } from '../credits/credits.service';
import { EntitlementsService } from '../entitlements/entitlements.service';
import { CheckoutService } from '../checkout/checkout.service';
import { X402Service } from '../checkout/x402.service';
import { assertPublicUrl } from '../workers/ssrf-guard';
import { postToPinnedAddress } from '../workers/pinned-post';
import { McpCaller } from './mcp-tools.service';
import * as paid from './paid-calls';
import * as signed from './signed-terms';
import { KeptAnswers } from './kept-answers';
import { McpX402Calls, Offer, X402_PAYMENT, usdcUnit, validCallKey } from './mcp-x402-calls';
import { gatewayResource } from './mcp-gateway-resource';

/** A proxied answer is a whole HTTP response to hand back unchanged. */
export interface ProxiedResponse {
  status: number;
  contentType: string;
  body: string;
}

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

export const UPSTREAM_TIMEOUT_MS = 30_000;
/** An MCP response is JSON; a megabyte is already a generous tool result. */
const MAX_UPSTREAM_BODY = 1024 * 1024;

@Injectable()
export class McpProxyService {
  private readonly logger = new Logger(McpProxyService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly credits: CreditsService,
    private readonly entitlements: EntitlementsService,
    private readonly checkout: CheckoutService,
    @Optional() private readonly config?: ConfigService,
    @Optional() private readonly x402?: X402Service,
    @Optional() private readonly x402Calls?: McpX402Calls,
  ) {}

  /** `max` for a server whose prices are ceilings, charged by what its results say was used. */
  private basis(server: any): paid.Basis {
    return server.usagePriced && !server.featureCode ? 'max' : 'fixed';
  }

  /** What an answered call is charged: its price, or what the server said it used, if less. */
  private used(server: any, body: string, cost: number): number {
    return this.basis(server) === 'max' ? paid.usedCredits(body, cost) : cost;
  }

  /** Where a server is called, which is also the name its signatures are under. */
  private resourceOf(server: { slug: string }): string {
    return this.config ? gatewayResource(this.config, server.slug) : server.slug;
  }

  /** The key that signs this server's offers and receipts; null where none can be made. */
  private signer(server: { id: string; slug: string }): signed.Signer | null {
    if (!this.config) return null;
    try {
      return signed.signerOf(server.id, this.resourceOf(server));
    } catch (error: any) {
      this.logger.warn(`No signing key for ${server.slug}: ${error?.message}`);
      return null;
    }
  }

  /** The terms of paying by x402, with the gateway's signature under them. */
  private signedOffer(server: any, stated: paid.Stated, accepts: Record<string, any>): paid.Stated {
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
  private x402Price(cost: number, offer: Offer): paid.Amount {
    return { amount: (BigInt(cost) * offer.perCredit).toString(), unit: usdcUnit() };
  }

  private async x402Offer(server: any): Promise<Offer | null> {
    if (!this.x402Calls) return null;
    return this.x402Calls.offer(server).catch((error: any) => {
      this.logger.warn(`x402 for ${server.slug} is unavailable: ${error?.message}`);
      return null;
    });
  }

  /**
   * The paid-calls extension is answered only where an operator of this
   * service switched it on, and then only to a client that declared it on the
   * request. Off, or undeclared, every path below is the gateway as it was.
   */
  private paidCalls(payload: any, server: { pricingMode: string }): boolean {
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
  private reserves(): boolean {
    return this.config?.get('MCP_RESERVE_BEFORE_CALL') === 'true';
  }

  /**
   * The least time a charged key is remembered, in seconds, as the gateway
   * states it to clients (MCP_KEY_LIFETIME_SECONDS, a day unless set, never
   * under a minute). The ledger itself keeps a key for good.
   */
  private keyLifetime(): number {
    const set = Number(this.config?.get('MCP_KEY_LIFETIME_SECONDS'));
    return Number.isInteger(set) && set >= 60 ? set : paid.KEY_LIFETIME_SECONDS;
  }

  private lookupEnabled(server: { pricingMode: string }): boolean {
    return (
      server.pricingMode === 'per_call' &&
      !!this.x402Calls &&
      this.config?.get('MCP_PAID_CALLS_ENABLED') === 'true' &&
      this.config.get('MCP_KEEP_ANSWERS_ENABLED') === 'true' &&
      this.config.get('MCP_X402_CALLS_ENABLED') === 'true'
    );
  }

  // Never forward or bill a lookup, even if this seller has disabled recovery.
  private async lookup(
    server: { id: string; pricingMode: string },
    caller: McpCaller,
    payload: any,
  ): Promise<ProxiedResponse> {
    const { id, params } = payload;
    const key = params?.operationKey;
    const meta = params?._meta;
    const reply = (body: string) => ({ status: 200, contentType: 'application/json', body });
    if (!this.lookupEnabled(server) || !this.x402Calls) {
      return reply(
        JSON.stringify({
          jsonrpc: '2.0',
          id: id ?? null,
          error: { code: -32601, message: 'Method not found' },
        }),
      );
    }
    if (
      typeof key !== 'string' ||
      !validCallKey(key) ||
      !meta?.[paid.CLIENT_CAPABILITIES]?.extensions?.[paid.CALL_OUTCOME] ||
      meta[paid.PROTOCOL_VERSION] !== paid.MCP_VERSION ||
      X402_PAYMENT in meta ||
      paid.PAID_CALLS in meta ||
      Object.keys(params).some((k) => k !== 'operationKey' && k !== '_meta')
    ) {
      return reply(paid.invalidPayment(id, 'Lookup takes operationKey and MCP metadata only.'));
    }
    const call = { method: paid.GET_OUTCOME, toolName: null, started: Date.now() };
    // The logical source is the current confirmed call and its retained answer.
    // A completed point read says nothing about prior records or late writes.
    const digest = await this.x402Calls.settledDigest(server.id, caller.userId, key).catch(() => {
      this.logger.warn('Could not read the settlement for an MCP lookup');
      return undefined;
    });
    const read = digest
      ? await this.keptAnswer(server, caller, call, key, digest, id)
      : { answer: null, exhausted: digest === null };
    return reply(paid.outcome(id, { key, exhausted: read.exhausted, body: read.answer?.body }));
  }

  private keptAnswers?: KeptAnswers;

  /**
   * The answer of a charged call, if it was kept: given again to the caller
   * who repeats that call under its key. Nothing runs and nothing is charged.
   * Only the lookup reports read coverage. Paid retries use the answer alone.
   */
  private async keptAnswer(
    server: any,
    caller: McpCaller,
    call: { method: string; toolName: string | null; started: number },
    key: string,
    digest: string,
    id: unknown,
  ): Promise<{ answer: ProxiedResponse | null; exhausted: boolean }> {
    if (this.config?.get('MCP_KEEP_ANSWERS_ENABLED') !== 'true')
      return { answer: null, exhausted: false };
    this.keptAnswers ??= new KeptAnswers(this.prisma as any);
    const kept = await this.keptAnswers.find(
      { serverId: server.id, userId: caller.userId, key, digest },
      id,
    );
    if (!kept.answer) return kept;
    await this.record(server.id, caller.userId, call.method, call.toolName, {
      outcome: 'replayed',
      detail: 'kept answer given again',
      latencyMs: Date.now() - call.started,
    });
    return kept;
  }

  /** Keep the answer a caller was just charged for. Never fails the call. */
  private async keepAnswer(
    server: any,
    caller: McpCaller,
    key: string,
    digest: string,
    response: ProxiedResponse,
  ): Promise<void> {
    if (this.config?.get('MCP_KEEP_ANSWERS_ENABLED') !== 'true') return;
    this.keptAnswers ??= new KeptAnswers(this.prisma as any);
    await this.keptAnswers.keep(
      { serverId: server.id, userId: caller.userId, key, digest },
      { body: response.body, contentType: response.contentType },
      this.keyLifetime(),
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

    if (method === paid.GET_OUTCOME) return this.lookup(server, caller, payload);
    const speaksPaidCalls = this.paidCalls(payload, server);

    if (this.isFree(method, server)) {
      const response = await this.forward(server, rawBody, mcpHeaders);
      await this.record(server.id, caller.userId, method, toolName, {
        outcome: response.status < 400 ? 'free' : 'upstream_error',
        latencyMs: Date.now() - started,
      });
      if (speaksPaidCalls && response.status < 400) {
        if (method === 'initialize' || method === 'server/discover') {
          const offer = await this.x402Offer(server);
          response.body = paid.advertise(
            response.body,
            paid.capability({
              x402Unit: offer ? usdcUnit() : null,
              keyLifetime: this.keyLifetime(),
              prepaid: !paid.x402Only(payload),
            }),
            this.lookupEnabled(server),
          );
        }
        if (method === 'tools/list') {
          const flat = await this.costOf(server, null);
          const direct = paid.x402Only(payload);
          const offer = direct ? await this.x402Offer(server) : null;
          response.body = paid.priceTools(
            response.body,
            (tool) => {
              const cost = tool === null ? flat : this.priceOf(server, tool, flat);
              if (!direct) return paid.credits(cost);
              if (offer) return this.x402Price(cost, offer);
              // A free tool stays free even when settlement is unavailable.
              return cost === 0 ? { amount: '0', unit: usdcUnit() } : null;
            },
            this.basis(server),
          );
        }
      }
      return response;
    }

    if (speaksPaidCalls) {
      return this.handlePaidCall(server, caller, payload, rawBody, mcpHeaders, {
        method,
        toolName,
        started,
      });
    }

    const denial = await this.authorize(server, caller, payload?.id ?? null, payload);
    if (denial) {
      await this.record(server.id, caller.userId, method, toolName, {
        outcome: 'denied',
        detail: denial.reason,
        latencyMs: Date.now() - started,
      });
      return denial.response;
    }

    const cost = server.pricingMode === 'per_call' ? await this.costOf(server, toolName) : 0;
    if (this.reserves() && cost > 0) {
      return this.held(server, caller, payload?.id ?? null, rawBody, mcpHeaders, {
        method,
        toolName,
        started,
        cost,
      });
    }

    const response = await this.forward(server, rawBody, mcpHeaders);
    if (response.status >= 400) {
      await this.record(server.id, caller.userId, method, toolName, {
        outcome: 'upstream_error',
        detail: `upstream ${response.status}`,
        latencyMs: Date.now() - started,
      });
      return response;
    }

    const charged = await this.charge(server, caller, this.used(server, response.body, cost));
    await this.record(server.id, caller.userId, method, toolName, {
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
    const hold = await this.hold(server, caller, key, call.cost);
    if (!hold.ok) {
      await this.record(server.id, caller.userId, call.method, call.toolName, {
        outcome: 'denied',
        detail: hold.reason,
        latencyMs: Date.now() - call.started,
      });
      return this.denial(
        server,
        caller,
        requestId,
        `This call costs ${call.cost} credit(s) and the account cannot cover it now (${hold.reason}).`,
      );
    }

    const response = await this.forward(server, rawBody, mcpHeaders);
    if (response.status >= 400) {
      await this.credits.releaseHold({ userId: caller.userId, idempotencyKey: key });
      await this.record(server.id, caller.userId, call.method, call.toolName, {
        outcome: 'upstream_error',
        detail: `upstream ${response.status}`,
        latencyMs: Date.now() - call.started,
      });
      return response;
    }

    // False only if the sweep already gave the hold back: the call ran longer
    // than a hold may live. Logged as unpaid, as a lost race used to be.
    const used = Math.min(this.used(server, response.body, call.cost), hold.credits);
    const settled = await this.credits.settleHold({
      userId: caller.userId,
      idempotencyKey: key,
      ...(used < hold.credits ? { amount: used } : {}),
    });
    await this.record(server.id, caller.userId, call.method, call.toolName, {
      outcome: settled ? 'ok' : 'unpaid',
      creditsCharged: settled ? used : 0,
      detail: settled ? undefined : 'hold released before the upstream answered',
      latencyMs: Date.now() - call.started,
    });
    return response;
  }

  private async hold(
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

  /**
   * One billable call from a client that speaks paid-calls.
   *
   * The differences from the path above are the client's, not the ledger's: it
   * named the most it will pay and a key for this call, so a price above its
   * ceiling is refused before anything runs, a retry is not charged twice, and
   * the answer carries what was charged. The refusal is a JSON-RPC error with
   * the terms, because a client that declared the extension is a host that can
   * act on it; the result-with-a-link above is for a model reading it.
   *
   * The order is check, forward, charge, or with MCP_RESERVE_BEFORE_CALL
   * hold, forward, settle: then a call that ends in an error, the upstream's
   * or the transport's, gets its hold back.
   */
  private async handlePaidCall(
    server: any,
    caller: McpCaller,
    payload: any,
    rawBody: string,
    mcpHeaders: Record<string, string>,
    call: { method: string; toolName: string | null; started: number },
  ): Promise<ProxiedResponse> {
    const id = payload?.id ?? null;
    const answer = (body: string): ProxiedResponse => ({
      status: 200,
      contentType: 'application/json',
      body,
    });
    const deny = async (body: string, detail: string): Promise<ProxiedResponse> => {
      await this.record(server.id, caller.userId, call.method, call.toolName, {
        outcome: 'denied',
        detail,
        latencyMs: Date.now() - call.started,
      });
      return answer(body);
    };

    const cost = await this.costOf(server, call.toolName);
    const auth = paid.authorization(payload);
    const reserve = this.reserves();
    // The caller's key, kept apart per server: the same key sent to two
    // servers is two calls, and one caller's key never meets another's.
    const key = auth && !('invalid' in auth) ? `mcp:${server.id}:${auth.operationKey}` : null;
    let hold: { credits: number } | null = null;
    let under: paid.Stated | undefined;
    // A key stands for one call. What that call is goes into the ledger row
    // with the charge, and a repeat is checked against it before any work.
    const digest = paid.callDigest({
      server: server.id,
      method: call.method,
      params: payload?.params,
    });
    if (auth && 'invalid' in auth) {
      return deny(paid.invalidPayment(id, auth.invalid), `invalid payment: ${auth.invalid}`);
    }

    if (cost > 0) {
      const offer = await this.x402Offer(server);
      const price = offer && this.x402Price(cost, offer);
      const x402: paid.X402Terms | null =
        offer && price && this.x402Calls
          ? {
              unit: price.unit,
              accepts: this.x402Calls.accepts(offer, BigInt(price.amount)),
            }
          : null;
      const basis = this.basis(server);
      // The terms of each way to pay for this call, with the hash a caller
      // names them by. Credits are paid to the gateway; x402 to its address.
      const state = (pays: string, price: paid.Amount, payee: string) =>
        paid.termsOf({
          method: call.method,
          pays,
          tool: call.toolName,
          params: payload?.params,
          price,
          payee,
          basis,
        });
      const prepaidTerms = state(
        'prepaid',
        { amount: String(cost), unit: paid.CREDIT_UNIT },
        this.config ? gatewayResource(this.config, server.slug) : server.slug,
      );
      const x402Terms =
        offer && price && x402
          ? this.signedOffer(server, state('x402', price, offer.payTo), x402.accepts)
          : null;
      // Both the first unpaid call and a rejected payment must quote
      // exactly the terms we just signed, even during a tariff change.
      const tool = call.toolName;
      if (x402 && offer && x402Terms && tool) {
        const amount = BigInt(x402Terms.terms.amount);
        x402.required = (error?: string) => {
          const required = this.x402Calls!.required(offer, amount, tool, error);
          const { terms, termsHashAlg, termsHash, offer: signature } = x402Terms;
          return {
            ...required,
            extensions: {
              ...required.extensions,
              [paid.PAID_CALLS]: { info: { terms, termsHashAlg, termsHash } },
              ...(signature
                ? { 'offer-receipt': { info: { offers: [{ ...signature, acceptIndex: 0 }] } } }
                : {}),
            },
          };
        };
      }
      const stated = x402Terms ? [prepaidTerms, x402Terms] : [prepaidTerms];
      under = prepaidTerms;
      if (!auth) {
        return deny(
          paid.refusal(payload, 'payment_required', { cost, x402, basis, stated }),
          'no authorization',
        );
      }
      if (auth.method === 'x402' && offer && call.toolName) {
        return this.x402Call(server, caller, payload, rawBody, mcpHeaders, call, {
          cost,
          auth,
          offer,
          x402: x402!,
          stated,
          under: x402Terms!,
        });
      }
      if (auth.method !== 'prepaid' || paid.x402Only(payload)) {
        return deny(
          paid.refusal(payload, 'unsupported_method', { cost, x402, basis, stated }),
          `method ${auth.method}`,
        );
      }
      if (auth.unit !== paid.CREDIT_UNIT) {
        return deny(
          paid.refusal(payload, 'unit_mismatch', { cost, x402, basis, stated }),
          `unit ${auth.unit}`,
        );
      }
      const earlier = await this.credits.chargeByKey(caller.userId, key!);
      if (earlier) {
        // The same call again under a key that paid for it: the caller lost
        // the answer. It gets the one it paid for, if that was kept. Asked
        // before today's price is: what was bought under the terms of then is
        // not refused because the terms changed since.
        if (earlier.metadata?.callDigest === digest) {
          const kept = await this.keptAnswer(server, caller, call, key!, digest, id);
          if (kept.answer) return kept.answer;
        }
        return deny(paid.keyUsed(id, earlier, digest), 'key already charged');
      }
      if (auth.maxCredits < cost) {
        return deny(
          paid.refusal(payload, 'over_max', { cost, x402, basis, stated }),
          `price ${cost} over the caller's ceiling ${auth.maxCredits}`,
        );
      }
      // The caller named the terms it read, and they are not these: the price
      // or the call changed since. Refused with the terms in force, uncharged.
      if (auth.termsHash && auth.termsHash !== prepaidTerms.termsHash) {
        return deny(
          paid.refusal(payload, 'terms_changed', { cost, x402, basis, stated }),
          'terms changed',
        );
      }
      if (reserve) {
        const taken = await this.hold(server, caller, key!, cost, digest);
        if (!taken.ok && taken.pending) {
          return deny(
            paid.invalidPayment(id, 'a call with this operationKey is still in progress'),
            'key in progress',
          );
        }
        if (!taken.ok) {
          return deny(
            paid.refusal(payload, 'insufficient_funds', {
              cost,
              x402,
              basis,
              stated,
              balance: taken.balance,
              ...(await this.topUp(server, caller)),
            }),
            taken.reason,
          );
        }
        // Charged between the look above and the hold, by another call under
        // the same key: the same rule, still before any work.
        if (taken.replayed) {
          return deny(
            paid.keyUsed(id, taken.earlier ?? { metadata: {}, createdAt: new Date() }, digest),
            'key already charged',
          );
        }
        hold = taken;
      } else {
        const balance = await this.credits.getBalance(caller.userId, server.serviceId);
        if (balance.balance < cost) {
          return deny(
            paid.refusal(payload, 'insufficient_funds', {
              cost,
              x402,
              basis,
              stated,
              balance: balance.balance,
              ...(await this.topUp(server, caller)),
            }),
            `insufficient credits (${balance.balance} < ${cost})`,
          );
        }
      }
    }

    const response = await this.forward(server, rawBody, mcpHeaders);
    if (response.status >= 400 || (cost > 0 && !paid.hasResult(response.body))) {
      if (hold) await this.credits.releaseHold({ userId: caller.userId, idempotencyKey: key! });
      await this.record(server.id, caller.userId, call.method, call.toolName, {
        outcome: 'upstream_error',
        detail:
          response.status >= 400
            ? `upstream ${response.status}`
            : paid.isJsonRpcError(response.body)
              ? 'upstream JSON-RPC error'
              : 'upstream answer is not a JSON-RPC result',
        latencyMs: Date.now() - call.started,
      });
      return response;
    }

    if (paid.modernTool(payload)) response.body = paid.complete(response.body);
    let charged: Awaited<ReturnType<McpProxyService['charge']>>;
    if (hold) {
      const used = Math.min(this.used(server, response.body, cost), hold.credits);
      const settled = await this.credits.settleHold({
        userId: caller.userId,
        idempotencyKey: key!,
        ...(used < hold.credits ? { amount: used } : {}),
      });
      charged = settled
        ? { ok: true, credits: used, replayed: false }
        : { ok: false, credits: 0, reason: 'hold released before the upstream answered' };
    } else if (cost > 0 && key) {
      charged = await this.charge(
        server,
        caller,
        this.used(server, response.body, cost),
        key,
        digest,
      );
      // Two calls sent at once under one key: both passed the look before the
      // work, one was charged, and this is the other. Its answer is withheld,
      // so sending two for the price of one gains nothing.
      if (charged.replayed) {
        await this.record(server.id, caller.userId, call.method, call.toolName, {
          outcome: 'unpaid',
          detail: 'answer withheld: the key was charged for another call',
          latencyMs: Date.now() - call.started,
        });
        return answer(
          paid.keyUsed(id, charged.earlier ?? { metadata: {}, createdAt: new Date() }, digest),
        );
      }
    } else {
      charged = { ok: true, credits: 0, replayed: false };
    }
    const chargeId = await this.record(server.id, caller.userId, call.method, call.toolName, {
      outcome: cost <= 0 ? 'free' : charged.ok ? 'ok' : 'unpaid',
      creditsCharged: charged.credits,
      detail: charged.ok ? undefined : charged.reason,
      latencyMs: Date.now() - call.started,
    });
    if (auth) {
      response.body = paid.statement(response.body, {
        credits: charged.ok ? charged.credits : 0,
        chargeId,
        replayed: false,
        under,
      });
      if (cost > 0 && key && charged.ok) {
        await this.keepAnswer(server, caller, key, digest, response);
      }
    }
    return response;
  }

  /**
   * One tool call paid directly by x402 (see mcp-x402-calls.ts).
   *
   * Verify and claim the payment, call the operator's server, settle. A call
   * that ends in an error gives the payment back unsent. If the settlement
   * fails after the server answered, the answer is withheld: x402's transport
   * says so, and a result handed out unpaid would make failing the
   * settlement worth trying.
   */
  private async x402Call(
    server: any,
    caller: McpCaller,
    payload: any,
    rawBody: string,
    mcpHeaders: Record<string, string>,
    call: { method: string; toolName: string | null; started: number },
    terms: {
      cost: number;
      auth: paid.Authorization;
      offer: Offer;
      x402: paid.X402Terms;
      stated: paid.Stated[];
      under: paid.Stated;
    },
  ): Promise<ProxiedResponse> {
    const calls = this.x402Calls!;
    const { cost, auth, offer, x402, stated, under } = terms;
    const id = payload?.id ?? null;
    const tool = call.toolName!;
    const amount = BigInt(cost) * offer.perCredit;
    const basis = this.basis(server);
    const price = { amount: amount.toString(), unit: x402.unit };
    const answer = (body: string): ProxiedResponse => ({
      status: 200,
      contentType: 'application/json',
      body,
    });
    const log = (outcome: string, detail?: string) =>
      this.record(server.id, caller.userId, call.method, tool, {
        outcome,
        detail,
        latencyMs: Date.now() - call.started,
      });
    const deny = async (body: string, detail: string) => {
      await log('denied', detail);
      return answer(body);
    };

    if (auth.unit.toLowerCase() !== x402.unit) {
      return deny(
        paid.refusal(payload, 'unit_mismatch', { cost, x402, price, basis, stated }),
        `unit ${auth.unit}`,
      );
    }
    if (!/^\d{1,78}$/.test(auth.max)) {
      return deny(
        paid.invalidPayment(id, "max.amount is a whole number of the asset's smallest unit."),
        'invalid payment: fractional max',
      );
    }
    if (!validCallKey(auth.operationKey)) {
      return deny(
        paid.invalidPayment(
          id,
          'With x402 the operationKey is 16 to 128 letters, digits, hyphens or underscores.',
        ),
        'invalid payment: key',
      );
    }
    // A key this caller has used is judged as the call it paid for, below:
    // today's price and terms are for calls that have not been paid yet.
    if (!(await calls.seen(server.id, caller.userId, auth.operationKey))) {
      if (BigInt(auth.max) < amount) {
        return deny(
          paid.refusal(payload, 'over_max', { cost, x402, price, basis, stated }),
          `price ${amount} over the caller's ceiling ${auth.max}`,
        );
      }
      if (auth.termsHash && auth.termsHash !== under.termsHash) {
        return deny(
          paid.refusal(payload, 'terms_changed', { cost, x402, price, basis, stated }),
          'terms changed',
        );
      }
    }
    const required = x402.required!;
    const raw = payload?.params?._meta?.[X402_PAYMENT];
    if (!raw) {
      return deny(paid.x402Required(payload, required()), 'no x402 payment');
    }

    const begun = await calls.begin({
      server,
      userId: caller.userId,
      tool,
      args: payload?.params?.arguments,
      key: auth.operationKey,
      max: auth.max,
      raw,
      offer,
      amount,
      ...(auth.binding ? { bound: paid.boundNonce(under.termsHash, auth.operationKey) } : {}),
      binds: paid.boundNonce(under.termsHash, auth.operationKey),
    });
    if (begun.kind === 'required') {
      return deny(paid.x402Required(payload, required(begun.error)), `x402 ${begun.reason}`);
    }
    if (begun.kind === 'invalid') {
      return deny(paid.invalidPayment(id, begun.detail), `invalid payment: ${begun.detail}`);
    }

    if (begun.kind === 'used') {
      // The same call, the same payment, already settled: the answer it
      // bought, if that was kept. `begin` has checked all three.
      const kept = begun.row.fingerprint
        ? await this.keptAnswer(server, caller, call, auth.operationKey, begun.row.fingerprint, id)
        : null;
      if (kept?.answer) return kept.answer;
      return deny(
        paid.keyUsed(
          id,
          { metadata: { callDigest: 'same' }, createdAt: begun.row.createdAt },
          'same',
          { amount: begun.row.settledRaw ?? begun.row.valueRaw, unit: x402.unit },
        ),
        'key already paid',
      );
    }

    const response = await this.forward(server, rawBody, mcpHeaders);
    if (response.status >= 400 || !paid.hasResult(response.body)) {
      await calls.release(begun.row);
      await log(
        'upstream_error',
        response.status >= 400
          ? `upstream ${response.status}`
          : paid.isJsonRpcError(response.body)
            ? 'upstream JSON-RPC error'
            : 'upstream answer is not a JSON-RPC result',
      );
      return response;
    }

    // Asked of the text the server sent, before anything here parses it again.
    const attestable = paid.hashable(response.body);
    if (paid.modernTool(payload)) response.body = paid.complete(response.body);
    const payer = begun.payer;
    // What the call used, never more than its price. An `exact` payment is
    // for the price; an `upto` one is settled for the use.
    const due = BigInt(this.used(server, response.body, cost)) * offer.perCredit;
    const settled = await calls.settle(offer, begun.paid, begun.row, due, begun.landed);
    if (!settled.ok) {
      await log('unpaid', `x402 settlement failed: ${settled.reason}`);
      return answer(
        paid.x402Required(
          payload,
          required('Settlement failed'),
          calls.response({
            success: false,
            payer,
            amount: due.toString(),
            transaction: settled.transaction,
            errorReason: settled.reason,
          }),
        ),
      );
    }
    const chargeId = await log(
      'ok',
      `x402 ${due} of USDC on Base, ${settled.transaction || 'nothing to settle'}`,
    );
    // Said of any payment whose nonce is the bound one, asked for or not.
    const bound =
      String(begun.row.nonce).toLowerCase() === paid.boundNonce(under.termsHash, auth.operationKey);
    const signer = this.signer(server);
    const accepted = x402.accepts as Record<string, any>;
    response.body = paid.x402Statement(response.body, {
      amount: due.toString(),
      unit: x402.unit,
      chargeId,
      replayed: false,
      under,
      bound,
      attestable,
      receipt: (resultHash) =>
        signer &&
        signed.receipt(signer, {
          network: String(accepted.network),
          resourceUrl: this.resourceOf(server),
          payer,
          issuedAt: Math.floor(Date.now() / 1000),
          transaction: settled.transaction ?? '',
          termsId: under.terms.termsId,
          termsHash: under.termsHash,
          operationKey: auth.operationKey,
          nonce: String(begun.row.nonce).toLowerCase(),
          bound,
          amount: due.toString(),
          asset: String(accepted.asset),
          resultHash,
        }),
      confirmed: settled.confirmed,
      response: calls.response({
        success: true,
        payer,
        amount: due.toString(),
        transaction: settled.transaction,
      }),
    });
    if (begun.row.fingerprint) {
      await this.keepAnswer(server, caller, auth.operationKey, begun.row.fingerprint, response);
    }
    return response;
  }

  private isFree(method: string, server: { pricingMode: string }): boolean {
    return server.pricingMode === 'free' || FREE_METHODS.has(method);
  }

  /**
   * May this caller make a billable call?
   *
   * A refusal is a JSON-RPC *result* carrying `isError` and, where the operator
   * named a price, a URL to buy at. An agent can read that and do something —
   * show the link, call the checkout tool, ask its user. A JSON-RPC error would
   * only end the turn.
   */
  private async authorize(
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
    const cost = await this.costOf(server, toolNameOf(payload));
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

  /** What one call of this tool costs; `null` is the server's own price. */
  private async costOf(server: any, toolName: string | null): Promise<number> {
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
  private priceOf(server: any, toolName: string, flat: number): number {
    if (server.featureCode) return flat;
    const prices = server.toolPrices;
    if (!prices || typeof prices !== 'object' || Array.isArray(prices)) return flat;
    if (!Object.prototype.hasOwnProperty.call(prices, toolName)) return flat;
    const price = (prices as Record<string, unknown>)[toolName];
    return typeof price === 'number' && Number.isInteger(price) && price >= 0 ? price : flat;
  }

  /** A refusal the agent can act on, with somewhere to pay when there is one. */
  private async denial(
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
  private async topUp(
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

  private async charge(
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
    if (cost <= 0 && this.basis(server) === 'max') {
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

  /**
   * Send the request on to the operator's own server.
   *
   * The URL belongs to whoever registered the server, which makes it
   * attacker-controlled input: it goes through the same guard and address
   * pinning the outbox publisher uses, so a hostname cannot resolve public for
   * the check and to the metadata service for the connection.
   */
  private async forward(
    server: any,
    rawBody: string,
    mcpHeaders: Record<string, string>,
  ): Promise<ProxiedResponse> {
    const guard = await assertPublicUrl(server.upstreamUrl);
    if (!guard.ok) {
      this.logger.error(
        `Refusing to forward to ${server.slug}: upstream ${server.upstreamUrl} is ${guard.reason}`,
      );
      return this.upstreamFailure('This server is misconfigured and cannot be reached.');
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      // The client's MCP transport headers (MCP-Protocol-Version, and in
      // 2026-07-28 Mcp-Method / Mcp-Name): without them a conformant
      // upstream refuses every modern request (-32020).
      ...mcpHeaders,
      ...this.operatorHeaders(server.upstreamHeaders),
    };

    try {
      const result = await postToPinnedAddress({
        url: server.upstreamUrl,
        addresses: guard.addresses ?? [],
        headers,
        body: rawBody,
        timeoutMs: UPSTREAM_TIMEOUT_MS,
        captureBody: { maxBytes: MAX_UPSTREAM_BODY },
      });

      return {
        status: result.status,
        contentType: result.contentType || 'application/json',
        body: result.body ?? '',
      };
    } catch (error: any) {
      this.logger.warn(`Upstream ${server.slug} failed: ${error.message}`);
      return this.upstreamFailure('The server behind this endpoint did not answer.');
    }
  }

  /** Header values are operator-supplied; only strings are forwarded. */
  private operatorHeaders(raw: unknown): Record<string, string> {
    if (!raw || typeof raw !== 'object') return {};
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof value === 'string' && /^[A-Za-z0-9-]+$/.test(key)) out[key] = value;
    }
    return out;
  }

  private upstreamFailure(text: string): ProxiedResponse {
    return {
      status: 502,
      contentType: 'application/json',
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32603, message: text },
      }),
    };
  }

  /**
   * The call log is the operator's revenue report and the customer's receipt,
   * so it is written for every outcome — including the ones nobody paid for.
   * Never allowed to fail the call it describes.
   */
  private async record(
    mcpServerId: string,
    userId: string,
    method: string,
    toolName: string | null,
    fields: { outcome: string; creditsCharged?: number; latencyMs?: number; detail?: string },
  ): Promise<string | null> {
    try {
      const row = await this.prisma.mcpCall.create({
        data: {
          mcpServerId,
          userId,
          method,
          toolName,
          outcome: fields.outcome,
          creditsCharged: fields.creditsCharged ?? 0,
          latencyMs: fields.latencyMs ?? null,
          detail: fields.detail ?? null,
        },
      });
      return row?.id ?? null;
    } catch (error: any) {
      this.logger.error(`Could not record MCP call for ${mcpServerId}: ${error.message}`);
      return null;
    }
  }
}

/**
 * The client's MCP transport headers, to carry to the upstream: every
 * `mcp-*` request header (MCP-Protocol-Version, Mcp-Method, Mcp-Name,
 * Mcp-Session-Id, and whatever a later revision adds under the prefix), and
 * nothing else. The client's own credentials and cookies are for billing, not
 * for the operator's server, so they never pass.
 */
export function mcpRequestHeaders(
  headers: Record<string, string | string[] | undefined>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers ?? {})) {
    if (!/^mcp-[a-z0-9-]+$/i.test(key)) continue;
    const v = Array.isArray(value) ? value.join(', ') : value;
    if (typeof v === 'string' && !/[\r\n]/.test(v)) out[key.toLowerCase()] = v;
  }
  return out;
}

function toolNameOf(payload: any): string | null {
  return payload?.method === 'tools/call' && typeof payload?.params?.name === 'string'
    ? payload.params.name
    : null;
}

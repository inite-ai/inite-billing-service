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

/** A proxied answer is a whole HTTP response to hand back unchanged. */
export interface ProxiedResponse {
  status: number;
  contentType: string;
  body: string;
}

/** Discovery is free. Charging for it breaks every client that connects. */
const FREE_METHODS = new Set([
  'initialize',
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
  ) {}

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

    const speaksPaidCalls = this.paidCalls(payload, server);

    if (this.isFree(method, server)) {
      const response = await this.forward(server, rawBody, mcpHeaders);
      await this.record(server.id, caller.userId, method, toolName, {
        outcome: response.status < 400 ? 'free' : 'upstream_error',
        latencyMs: Date.now() - started,
      });
      if (speaksPaidCalls && response.status < 400) {
        if (method === 'initialize') response.body = paid.advertise(response.body);
        if (method === 'tools/list') {
          const flat = await this.costOf(server, null);
          response.body = paid.priceTools(response.body, (tool) =>
            tool === null ? flat : this.priceOf(server, tool, flat),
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

    const charged = await this.charge(server, caller, cost);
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
    const settled = await this.credits.settleHold({ userId: caller.userId, idempotencyKey: key });
    await this.record(server.id, caller.userId, call.method, call.toolName, {
      outcome: settled ? 'ok' : 'unpaid',
      creditsCharged: settled ? hold.credits : 0,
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
  ): Promise<
    | { ok: true; credits: number; replayed: boolean }
    | { ok: false; reason: string; pending: boolean; balance: number }
  > {
    const result = await this.credits.consume({
      userId: caller.userId,
      serviceId: server.serviceId,
      ...(server.featureCode ? { featureCode: server.featureCode, units: 1 } : { amount: cost }),
      description: `MCP call to ${server.name}`,
      metadata: { via: 'mcp-gateway', mcpServerId: server.id, slug: server.slug },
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
    const key = auth && !('invalid' in auth) ? `mcp:${server.id}:${auth.idempotencyKey}` : null;
    let hold: { credits: number; replayed: boolean } | null = null;
    if (auth && 'invalid' in auth) {
      return deny(paid.invalidPayment(id, auth.invalid), `invalid payment: ${auth.invalid}`);
    }

    if (cost > 0) {
      if (!auth) return deny(paid.refusal(id, 'payment_required', { cost }), 'no authorization');
      if (auth.method !== 'prepaid') {
        return deny(paid.refusal(id, 'unsupported_method', { cost }), `method ${auth.method}`);
      }
      if (auth.unit !== paid.CREDIT_UNIT) {
        return deny(paid.refusal(id, 'unit_mismatch', { cost }), `unit ${auth.unit}`);
      }
      if (auth.maxCredits < cost) {
        return deny(
          paid.refusal(id, 'over_max', { cost }),
          `price ${cost} over the caller's ceiling ${auth.maxCredits}`,
        );
      }
      if (reserve) {
        const taken = await this.hold(server, caller, key!, cost);
        if (!taken.ok && taken.pending) {
          return deny(
            paid.invalidPayment(id, 'a call with this idempotencyKey is still in progress'),
            'key in progress',
          );
        }
        if (!taken.ok) {
          return deny(
            paid.refusal(id, 'insufficient_funds', {
              cost,
              balance: taken.balance,
              ...(await this.topUp(server, caller)),
            }),
            taken.reason,
          );
        }
        hold = taken;
      } else {
        const balance = await this.credits.getBalance(caller.userId, server.serviceId);
        if (balance.balance < cost) {
          return deny(
            paid.refusal(id, 'insufficient_funds', {
              cost,
              balance: balance.balance,
              ...(await this.topUp(server, caller)),
            }),
            `insufficient credits (${balance.balance} < ${cost})`,
          );
        }
      }
    }

    const response = await this.forward(server, rawBody, mcpHeaders);
    if (response.status >= 400 || paid.isJsonRpcError(response.body)) {
      // A hold made for this call goes back; a replayed one was an earlier
      // call's charge and stays.
      if (hold && !hold.replayed) {
        await this.credits.releaseHold({ userId: caller.userId, idempotencyKey: key! });
      }
      await this.record(server.id, caller.userId, call.method, call.toolName, {
        outcome: 'upstream_error',
        detail: response.status >= 400 ? `upstream ${response.status}` : 'upstream JSON-RPC error',
        latencyMs: Date.now() - call.started,
      });
      return response;
    }

    let charged: { ok: boolean; credits: number; reason?: string; replayed?: boolean };
    if (hold) {
      const settled =
        hold.replayed ||
        (await this.credits.settleHold({ userId: caller.userId, idempotencyKey: key! }));
      charged = settled
        ? { ok: true, credits: hold.credits, replayed: hold.replayed }
        : { ok: false, credits: 0, reason: 'hold released before the upstream answered' };
    } else if (cost > 0 && key) {
      charged = await this.charge(server, caller, cost, key);
    } else {
      charged = { ok: true, credits: 0, replayed: false };
    }
    const chargeId = await this.record(server.id, caller.userId, call.method, call.toolName, {
      outcome: cost <= 0 ? 'free' : charged.ok ? 'ok' : 'unpaid',
      creditsCharged: charged.replayed ? 0 : charged.credits,
      detail: charged.ok ? (charged.replayed ? 'replayed' : undefined) : charged.reason,
      latencyMs: Date.now() - call.started,
    });
    if (auth) {
      response.body = paid.statement(response.body, {
        credits: charged.ok ? charged.credits : 0,
        chargeId,
        replayed: Boolean(charged.replayed),
      });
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
  ): Promise<{ ok: boolean; credits: number; reason?: string; replayed?: boolean }> {
    const result = await this.credits.consume({
      userId: caller.userId,
      serviceId: server.serviceId,
      ...(server.featureCode ? { featureCode: server.featureCode, units: 1 } : { amount: cost }),
      description: `MCP call to ${server.name}`,
      metadata: { via: 'mcp-gateway', mcpServerId: server.id, slug: server.slug },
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

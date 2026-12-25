import { CreditsService } from '../../credits/credits.service';
import { McpCaller } from '../mcp-tools.service';
import * as paid from '../paid-calls';
import { McpX402Calls } from '../mcp-x402-calls';
import { Answers } from './answers';
import { CallLog } from './call-log';
import { Ledger } from './ledger';
import { Offers } from './offers';
import { Pricing } from './pricing';
import { Refusals } from './refusals';
import { GatewaySettings } from './settings';
import { CallInfo, ProxiedResponse } from './types';
import { Upstream } from './upstream';
import { X402Call } from './x402-call';

/** A billable call from a client that declared the paid-calls extension. */
export class PaidCall {
  constructor(
    private readonly credits: CreditsService,
    private readonly settings: GatewaySettings,
    private readonly pricing: Pricing,
    private readonly offers: Offers,
    private readonly ledger: Ledger,
    private readonly refusals: Refusals,
    private readonly answers: Answers,
    private readonly log: CallLog,
    private readonly upstream: Upstream,
    private readonly x402: X402Call,
    private readonly x402Calls?: McpX402Calls,
  ) {}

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
  async handle(
    server: any,
    caller: McpCaller,
    payload: any,
    rawBody: string,
    mcpHeaders: Record<string, string>,
    call: CallInfo,
  ): Promise<ProxiedResponse> {
    const id = payload?.id ?? null;
    const answer = (body: string): ProxiedResponse => ({
      status: 200,
      contentType: 'application/json',
      body,
    });
    const deny = async (body: string, detail: string): Promise<ProxiedResponse> => {
      await this.log.record(server.id, caller.userId, call.method, call.toolName, {
        outcome: 'denied',
        detail,
        latencyMs: Date.now() - call.started,
      });
      return answer(body);
    };

    const cost = await this.pricing.costOf(server, call.toolName);
    const auth = paid.authorization(payload);
    const reserve = this.settings.reserves();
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
      const offer = await this.offers.x402Offer(server);
      const price = offer && this.offers.x402Price(cost, offer);
      const x402: paid.X402Terms | null =
        offer && price && this.x402Calls
          ? {
              unit: price.unit,
              accepts: this.x402Calls.accepts(offer, BigInt(price.amount)),
            }
          : null;
      const basis = this.pricing.basis(server);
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
        this.offers.resourceOf(server),
      );
      const x402Terms =
        offer && price && x402
          ? this.offers.signedOffer(server, state('x402', price, offer.payTo), x402.accepts)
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
        return this.x402.handle(server, caller, payload, rawBody, mcpHeaders, call, {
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
          const kept = await this.answers.keptAnswer(server, caller, call, key!, digest, id);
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
        const taken = await this.ledger.hold(server, caller, key!, cost, digest);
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
              ...(await this.refusals.topUp(server, caller)),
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
              ...(await this.refusals.topUp(server, caller)),
            }),
            `insufficient credits (${balance.balance} < ${cost})`,
          );
        }
      }
    }

    const response = await this.upstream.forward(server, rawBody, mcpHeaders);
    if (response.status >= 400 || (cost > 0 && !paid.hasResult(response.body))) {
      if (hold) await this.credits.releaseHold({ userId: caller.userId, idempotencyKey: key! });
      await this.log.record(server.id, caller.userId, call.method, call.toolName, {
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
    let charged: Awaited<ReturnType<Ledger['charge']>>;
    if (hold) {
      const used = Math.min(this.pricing.used(server, response.body, cost), hold.credits);
      const settled = await this.credits.settleHold({
        userId: caller.userId,
        idempotencyKey: key!,
        ...(used < hold.credits ? { amount: used } : {}),
      });
      charged = settled
        ? { ok: true, credits: used, replayed: false }
        : { ok: false, credits: 0, reason: 'hold released before the upstream answered' };
    } else if (cost > 0 && key) {
      charged = await this.ledger.charge(
        server,
        caller,
        this.pricing.used(server, response.body, cost),
        key,
        digest,
      );
      // Two calls sent at once under one key: both passed the look before the
      // work, one was charged, and this is the other. Its answer is withheld,
      // so sending two for the price of one gains nothing.
      if (charged.replayed) {
        await this.log.record(server.id, caller.userId, call.method, call.toolName, {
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
    const chargeId = await this.log.record(server.id, caller.userId, call.method, call.toolName, {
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
        await this.answers.keepAnswer(server, caller, key, digest, response);
      }
    }
    return response;
  }
}

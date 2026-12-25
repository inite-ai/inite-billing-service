import { McpCaller } from '../mcp-tools.service';
import * as paid from '../paid-calls';
import * as signed from '../signed-terms';
import { McpX402Calls, Offer, X402_PAYMENT, validCallKey } from '../mcp-x402-calls';
import { Answers } from './answers';
import { CallLog } from './call-log';
import { Offers } from './offers';
import { Pricing } from './pricing';
import { CallInfo, ProxiedResponse } from './types';
import { Upstream } from './upstream';

/** A tool call that the caller pays for directly, by x402. */
export class X402Call {
  constructor(
    private readonly pricing: Pricing,
    private readonly offers: Offers,
    private readonly answers: Answers,
    private readonly log: CallLog,
    private readonly upstream: Upstream,
    private readonly x402Calls?: McpX402Calls,
  ) {}

  /**
   * One tool call paid directly by x402 (see mcp-x402-calls.ts).
   *
   * Verify and claim the payment, call the operator's server, settle. A call
   * that ends in an error gives the payment back unsent. If the settlement
   * fails after the server answered, the answer is withheld: x402's transport
   * says so, and a result handed out unpaid would make failing the
   * settlement worth trying.
   */
  async handle(
    server: any,
    caller: McpCaller,
    payload: any,
    rawBody: string,
    mcpHeaders: Record<string, string>,
    call: CallInfo,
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
    const basis = this.pricing.basis(server);
    const price = { amount: amount.toString(), unit: x402.unit };
    const answer = (body: string): ProxiedResponse => ({
      status: 200,
      contentType: 'application/json',
      body,
    });
    const log = (outcome: string, detail?: string) =>
      this.log.record(server.id, caller.userId, call.method, tool, {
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
        ? await this.answers.keptAnswer(
            server,
            caller,
            call,
            auth.operationKey,
            begun.row.fingerprint,
            id,
          )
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

    const response = await this.upstream.forward(server, rawBody, mcpHeaders);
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
    const due = BigInt(this.pricing.used(server, response.body, cost)) * offer.perCredit;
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
    const signer = this.offers.signer(server);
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
          resourceUrl: this.offers.resourceOf(server),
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
      await this.answers.keepAnswer(
        server,
        caller,
        auth.operationKey,
        begun.row.fingerprint,
        response,
      );
    }
    return response;
  }
}

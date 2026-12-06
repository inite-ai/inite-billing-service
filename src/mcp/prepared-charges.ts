import { Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash } from 'crypto';
import { CreditsService } from '../credits/credits.service';
import { CREDIT_UNIT, canonical } from './paid-calls';

/**
 * Several credit charges that stand or fall together, tried before they are
 * made.
 *
 * A product module that has done work for several customers, or several kinds
 * of work for one, charges for it call by call today, and a list that fails
 * halfway leaves the first half charged. Here the list is first *prepared*: run
 * for real inside a transaction and then undone, so what comes back is exactly
 * what the ledger would do — which charges pass, what each balance would be —
 * with nothing moved. The answer carries one hash over the charges and the
 * state of the balances they were tried on.
 *
 * *Committing* names that hash. The charges are made in one transaction behind
 * the locks of every balance involved, and only if the hash still holds: a
 * balance that changed in between, or a charge that is not the one prepared,
 * makes the list `stale` and nothing is charged. A charge that fails undoes
 * the ones before it. A list that was committed answers the same again and
 * charges nothing.
 *
 * Nothing is stored between the two steps: the caller sends the charges both
 * times and the hash proves they are the same ones on the same balances.
 */
export interface ChargeRequest {
  user_id: string;
  amount?: number;
  feature_code?: string;
  units?: number;
  description?: string;
}

/** The terms of one charge: only strings, hashed in their canonical JSON form. */
export interface ChargeTerms {
  tool: 'consume_credits';
  argumentsHash: string;
  amount: string;
  currency: typeof CREDIT_UNIT;
  payee: string;
  /** The state of the balance the charge was tried on. Changes whenever the balance does. */
  basis: string;
}

export const MAX_PREPARED_CHARGES = 50;

const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
export const chargeHash = (terms: ChargeTerms) => sha256(canonical(terms));
/** What a commit names: SHA-256 over the hashes of the charges, in order, joined by a line feed. */
export const listHash = (hashes: string[]) => sha256(hashes.join('\n'));

@Injectable()
export class PreparedCharges {
  constructor(
    private readonly credits: CreditsService,
    @Optional() private readonly config?: ConfigService,
  ) {}

  /** Off unless MCP_PREPARED_CHARGES_ENABLED is 'true': the two tools are not offered at all. */
  enabled(): boolean {
    return this.config?.get('MCP_PREPARED_CHARGES_ENABLED') === 'true';
  }

  private validate(charges: ChargeRequest[]): void {
    if (!Array.isArray(charges) || charges.length === 0)
      throw new Error('charges must be a non-empty list');
    if (charges.length > MAX_PREPARED_CHARGES)
      throw new Error(`At most ${MAX_PREPARED_CHARGES} charges in one list`);
    for (const [i, c] of charges.entries()) {
      if (!c?.user_id) throw new Error(`charges[${i}]: user_id is required`);
      const flat = c.amount !== undefined;
      const metered = c.feature_code !== undefined;
      if (flat === metered)
        throw new Error(`charges[${i}]: give either amount or feature_code with units`);
      if (flat && (!Number.isInteger(c.amount) || c.amount! <= 0))
        throw new Error(`charges[${i}]: amount must be a positive whole number`);
    }
  }

  private consumeArgs(c: ChargeRequest, serviceId: string | undefined) {
    return {
      userId: c.user_id,
      serviceId,
      amount: c.amount,
      featureCode: c.feature_code,
      units: c.units,
      description: c.description,
    };
  }

  private termsOf(
    c: ChargeRequest,
    credits: number,
    serviceId: string | undefined,
    basis: string,
  ): ChargeTerms {
    // Only what decides the charge: a field the caller did not send is not there.
    const args = Object.fromEntries(Object.entries(c).filter(([, v]) => v !== undefined));
    return {
      tool: 'consume_credits',
      argumentsHash: `sha256:${sha256(canonical(args))}`,
      amount: String(credits),
      currency: CREDIT_UNIT,
      payee: serviceId ?? 'platform',
      basis,
    };
  }

  /** The trial run. Nothing is charged, whatever comes back. */
  async prepare(charges: ChargeRequest[], serviceId: string | undefined) {
    this.validate(charges);
    const accounts = charges.map((c) => ({ userId: c.user_id, serviceId }));
    const tried = await this.credits.together(
      accounts,
      async (ctx) => {
        const out = [];
        for (const c of charges) {
          const credits = await this.credits.creditsFor(this.consumeArgs(c, serviceId));
          const terms = this.termsOf(c, credits, serviceId, ctx.basis(c.user_id, serviceId));
          const r = await ctx.charge({
            ...this.consumeArgs(c, serviceId),
            metadata: { via: 'mcp', prepared: true },
          });
          out.push({
            terms,
            hash: chargeHash(terms),
            simulated: {
              success: r.success,
              credits,
              remaining_balance: r.remainingBalance,
              error: r.error ?? null,
              ...(r.quota ? { quota: r.quota } : {}),
            },
          });
        }
        return out;
      },
      { rollback: true },
    );
    const failing = tried.flatMap((t, i) => (t.simulated.success ? [] : [i]));
    return {
      // A list with a charge that would fail has no hash: there is nothing to commit.
      committable: failing.length === 0,
      ...(failing.length === 0
        ? { hash: listHash(tried.map((t) => t.hash)), hashAlg: 'sha-256-jcs' as const }
        : { would_fail: failing }),
      total_credits: tried.reduce((sum, t) => sum + t.simulated.credits, 0),
      charges: tried.map((t, i) => ({ user_id: charges[i].user_id, ...t })),
    };
  }

  /** The charges, all or none, if they are still the ones that were prepared on the balances as they were. */
  async commit(charges: ChargeRequest[], hash: string, serviceId: string | undefined) {
    this.validate(charges);
    if (!/^[0-9a-f]{64}$/.test(hash))
      throw new Error('hash must be the 64 hex characters prepare_charges returned');
    const key = (i: number) => `prepared:${hash}:${i}`;
    class Failed extends Error {
      constructor(
        readonly index: number,
        readonly why: { error: string | null; remaining_balance: number; quota?: unknown },
      ) {
        super('failed');
      }
    }
    try {
      return await this.credits.together(
        charges.map((c) => ({ userId: c.user_id, serviceId })),
        async (ctx) => {
          // A list that was committed under this hash: the same answer, and nothing charged.
          const before = [];
          for (const [i, c] of charges.entries())
            before.push(await ctx.chargedUnder(c.user_id, key(i)));
          if (before.every(Boolean))
            return {
              committed: true,
              replayed: true,
              hash,
              committed_at: before[0]!.createdAt.toISOString(),
            };
          if (before.some(Boolean))
            throw new Error('These are not the charges that were committed under this hash');

          const hashes = [];
          for (const c of charges) {
            const credits = await this.credits.creditsFor(this.consumeArgs(c, serviceId));
            hashes.push(
              chargeHash(this.termsOf(c, credits, serviceId, ctx.basis(c.user_id, serviceId))),
            );
          }
          if (listHash(hashes) !== hash) {
            return {
              committed: false,
              reason: 'stale',
              message:
                'Nothing was charged: the charges, or the balances they were prepared on, are not what this hash names. Prepare again.',
            };
          }
          const done = [];
          for (const [i, c] of charges.entries()) {
            const r = await ctx.charge({
              ...this.consumeArgs(c, serviceId),
              idempotencyKey: key(i),
              metadata: { via: 'mcp', preparedHash: hash, index: i },
            });
            // Thrown, so that the transaction undoes the charges before this one.
            if (!r.success || r.replayed) {
              throw new Failed(i, {
                error: r.replayed ? 'Already charged under this list' : (r.error ?? null),
                remaining_balance: r.remainingBalance,
                quota: r.quota,
              });
            }
            done.push({ user_id: c.user_id, remaining_balance: r.remainingBalance });
          }
          return { committed: true, replayed: false, hash, charges: done };
        },
      );
    } catch (e) {
      if (!(e instanceof Failed)) throw e;
      return {
        committed: false,
        reason: 'failed',
        message:
          'Nothing was charged: one charge did not go through, and the ones before it were undone.',
        failed: { index: e.index, ...e.why },
      };
    }
  }
}

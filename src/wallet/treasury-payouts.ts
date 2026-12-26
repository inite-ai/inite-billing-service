import { randomBytes } from 'node:crypto';
import { ConflictException, Logger } from '@nestjs/common';
import type { Treasury } from '@prisma/client';
import { formatUnits, parseUnits } from 'viem';
import { PrismaService } from '../common/services/prisma.service';
import { loadCryptoSettings } from '../adapters/crypto/crypto-config';
import { USDC_ABI, baseClient } from '../adapters/crypto/x402/relayer';
import {
  Authorization,
  DecodedPayment,
  X402_CHAIN,
  X402_NETWORK,
  typedDataPayload,
  usdcAddress,
} from '../adapters/crypto/x402/protocol';
import { Settlements } from '../adapters/crypto/x402/settlements';
import { SIGN_RAW_PAYLOAD_PATH, joinSignature, signRawPayloadRequest } from './turnkey-sign';
import { TurnkeyWallets } from './turnkey-wallets';

export const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * One payout of the treasury from its row to the chain: opened once per order
 * under the treasury lock, attempted with a nonce saved before signing, and
 * settled from the chain when an attempt's end is not known.
 */
export class TreasuryPayouts {
  constructor(
    private readonly prisma: PrismaService,
    private readonly settlements: Settlements,
    private readonly turnkey: TurnkeyWallets,
    private readonly logger: Logger,
  ) {}

  /** The payout row for an order, made once, under the treasury lock (daily limit). */
  async open(t: Treasury, orderId: string, to: `0x${string}`, value: bigint) {
    try {
      return await this.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${t.id}))`;
        const existing = await tx.treasuryPayout.findUnique({ where: { orderId } });
        if (existing) return null;
        const sent = await this.sentSince(t.id, new Date(Date.now() - DAY_MS), tx);
        const over =
          value > parseUnits(t.perTransfer, 6) || sent + value > parseUnits(t.dailyLimit, 6);
        return tx.treasuryPayout.create({
          data: {
            treasuryId: t.id,
            orderId,
            to,
            valueRaw: value.toString(),
            status: over ? 'held' : 'signing',
            ...(over ? { error: 'Over the treasury limit; an admin sends it by hand' } : {}),
          },
        });
      });
    } catch (error: any) {
      if (error?.code === 'P2002') return null;
      throw error;
    }
  }

  /** One attempt: a fresh nonce saved first, then sign, relay, record. */
  async attempt(t: Treasury, payoutId: string): Promise<void> {
    const relayer = await this.settlements.relayer();
    if (!relayer) return; // stays "signing" with no nonce: tried next minute
    const now = Math.floor(Date.now() / 1000);
    const nonce = `0x${randomBytes(32).toString('hex')}` as `0x${string}`;
    const validBefore = now + 600;
    // Take the attempt: only a payout with no live attempt gets a nonce.
    const taken = await this.prisma.treasuryPayout.updateMany({
      where: { id: payoutId, status: 'signing', nonce: null },
      data: { nonce, validBefore: new Date(validBefore * 1000), attempts: { increment: 1 } },
    });
    if (taken.count === 0) return;
    const payout = await this.prisma.treasuryPayout.findUniqueOrThrow({ where: { id: payoutId } });
    const mark = (data: Record<string, unknown>) =>
      this.prisma.treasuryPayout.update({ where: { id: payoutId }, data });
    const authorization: Authorization = {
      from: t.address as `0x${string}`,
      to: payout.to as `0x${string}`,
      value: BigInt(payout.valueRaw),
      validAfter: 0n,
      validBefore: BigInt(validBefore),
      nonce,
    };
    let hash: `0x${string}` | null = null;
    let claimId: string | null = null;
    try {
      const result = await this.turnkey.submitWithKey(
        SIGN_RAW_PAYLOAD_PATH,
        signRawPayloadRequest({
          organizationId: t.subOrganizationId,
          signWith: t.address,
          payload: typedDataPayload(authorization),
        }),
        { publicKey: t.signerPublicKey, privateKey: t.signerPrivateKey },
      );
      const payment: DecodedPayment = {
        version: 2,
        scheme: 'exact',
        network: X402_NETWORK,
        asset: usdcAddress(),
        authorization,
        signature: joinSignature(result.signRawPayloadResult),
      };
      await relayer.verify(payment);
      const claim = await this.settlements.claim(payment, {
        orderId: payout.orderId,
        invoiceId: `treasury:${payout.id}:${payout.attempts}`,
      });
      if (!claim.claimed) throw new ConflictException('This authorization is already under way');
      claimId = claim.row.id;
      hash = await this.settlements.submit(relayer, payment, claimId);
      await mark({ status: 'submitted', txHash: hash, error: null });
    } catch (error: any) {
      // Never overwrite a submitted attempt: the reconcile reads the chain.
      if (!hash)
        await mark({ status: 'failed', error: String(error?.message ?? error).slice(0, 500) });
      this.logger.warn(`Top-up payout ${payoutId} attempt failed: ${error?.message}`);
      return;
    }
    try {
      const mined = await this.settlements.confirm(relayer, hash, claimId!);
      if (mined !== null)
        await mark(mined ? { status: 'mined' } : { error: 'Transaction reverted' });
      this.logger.log(
        `Top-up ${payout.orderId}: ${formatUnits(BigInt(payout.valueRaw), 6)} USDC to ${payout.to}, tx ${hash}`,
      );
    } catch (error: any) {
      this.logger.warn(
        `Top-up payout ${payoutId} sent (${hash}), not confirmed yet: ${error?.message}`,
      );
    }
  }

  /**
   * Settle attempts that are not known to be done, from the chain: a used
   * nonce is paid; an unused one whose authorization expired can never be
   * used, so the payout gets a fresh attempt.
   */
  async reconcile(t: Treasury): Promise<void> {
    const open = await this.prisma.treasuryPayout.findMany({
      where: {
        treasuryId: t.id,
        status: { in: ['signing', 'submitted', 'failed'] },
        nonce: { not: null },
      },
      take: 20,
    });
    if (open.length === 0) return;
    const settings = await loadCryptoSettings(this.prisma);
    const client = baseClient(settings?.rpcUrls[X402_CHAIN]);
    for (const p of open) {
      const used = await client
        .readContract({
          address: usdcAddress(),
          abi: USDC_ABI,
          functionName: 'authorizationState',
          args: [t.address as `0x${string}`, p.nonce as `0x${string}`],
        })
        .catch(() => null);
      if (used === null) continue; // can't tell: leave it
      if (used) {
        await this.prisma.treasuryPayout.update({
          where: { id: p.id },
          data: { status: 'mined', error: null },
        });
        continue;
      }
      // Unused, and past its expiry (with a margin for block time): dead for good.
      if (p.validBefore && p.validBefore.getTime() < Date.now() - 120_000) {
        if (p.attempts >= 5) {
          await this.prisma.treasuryPayout.update({
            where: { id: p.id },
            data: {
              status: 'held',
              error: `Not paid after ${p.attempts} attempts; an admin looks at it`,
            },
          });
          continue;
        }
        const reset = await this.prisma.treasuryPayout.updateMany({
          where: { id: p.id, nonce: p.nonce },
          data: { status: 'signing', nonce: null, validBefore: null, txHash: null },
        });
        if (reset.count === 1) await this.attempt(t, p.id);
      }
    }
  }

  async sentSince(treasuryId: string, since: Date, db: any = this.prisma): Promise<bigint> {
    const rows = await db.treasuryPayout.findMany({
      where: {
        treasuryId,
        createdAt: { gte: since },
        status: { in: ['signing', 'submitted', 'mined', 'failed'] },
      },
      select: { valueRaw: true },
    });
    return rows.reduce((sum: bigint, r: { valueRaw: string }) => sum + BigInt(r.valueRaw), 0n);
  }
}

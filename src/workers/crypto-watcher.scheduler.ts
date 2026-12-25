import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../common/services/prisma.service';
import { DistributedLockService } from '../common/locks/distributed-lock.service';
import { PaymentOrchestratorService } from '../payment-orchestrator/payment-orchestrator.service';
import { WebhooksService } from '../webhooks/webhooks.service';
import { RAILS } from '../common/connectors/rail';
import { CryptoAdapter } from '../adapters/crypto/crypto.adapter';
import { CHAINS, CHAIN_IDS, ChainId, receiverKey } from '../adapters/crypto/chains';
import { loadCryptoSettings } from '../adapters/crypto/crypto-config';
import { watcherFor } from '../adapters/crypto/watchers';

/** How far before an invoice was opened to look, for clock skew between us and the chain's indexer. */
const LOOKBACK_SLACK_MS = 10 * 60 * 1000;

/** How many unfinished payments one poll takes up; the rest wait for the next. */
const RESUME_BATCH = 100;

/**
 * Payment states a final transfer can still change: waiting for the money, or
 * closed before it came (the processor settles those late). A payment already
 * `paid` or `refunded` has had its money applied and is left alone.
 */
const UNSETTLED_INTENT_STATUSES = ['created', 'opened', 'expired', 'failed'];

export interface ChainPollStatus {
  chain: ChainId;
  lastPolledAt: string | null;
  lastError: string | null;
  /** Transfers seen on the last successful poll. */
  transfersSeen: number;
  watching: boolean;
}

export interface PollReport {
  ranAt: string;
  /** Payments a previous run left half way that this one handed to the processor. */
  resumed: number;
  expired: number;
  chains: ChainPollStatus[];
}

/**
 * Watches the chains for payments into the rail's wallets.
 *
 * Every 30 seconds, for each chain and token with an invoice that can still be
 * paid, it asks the chain's public API for recent incoming transfers and runs
 * each through the ledger. A transfer that moves an invoice forward becomes an
 * ordinary webhook event, so settlement goes through the same processor,
 * reconciliation and state machine as every other rail — this class decides
 * nothing about orders itself.
 *
 * Recording a transfer and raising its event are several writes — the
 * transfer and its invoice, the transfer on the payment, the event — and the
 * process can stop between any two. So every poll first looks for a final
 * transfer on an invoice whose payment is unsettled and has no event, and
 * finishes it: see {@link resume}. Where a block scanner has read up to is
 * saved only after everything it returned is recorded, for the same reason.
 *
 * It only polls chains that have something to wait for, so an idle shop makes
 * no calls at all. It also closes invoices whose deadline and grace period
 * have both passed, which is what releases their amounts and expires orders
 * nobody paid.
 */
@Injectable()
export class CryptoWatcherScheduler {
  private readonly logger = new Logger(CryptoWatcherScheduler.name);
  private readonly status = new Map<ChainId, ChainPollStatus>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly orchestrator: PaymentOrchestratorService,
    private readonly webhooks: WebhooksService,
    private readonly lock: DistributedLockService,
  ) {}

  @Cron('*/30 * * * * *')
  async tick(): Promise<void> {
    await this.lock.runWithLock('crypto-watcher', 5 * 60_000, async () => {
      await this.poll();
    });
  }

  /**
   * Keep exchange rates fresh while the rail is on, so the first checkout of
   * the day is not the one that waits for a rate source.
   */
  @Cron('17 * * * *')
  async refreshRates(): Promise<void> {
    await this.lock.runWithLock('crypto-fx', 5 * 60_000, async () => {
      const settings = await loadCryptoSettings(this.prisma);
      const adapter = this.adapter();
      if (!settings?.isActive || !adapter) return;
      try {
        const { source, count } = await adapter.fx.refresh({ force: true });
        this.logger.log(`Exchange rates refreshed from ${source} (${count} currencies)`);
      } catch (error: any) {
        this.logger.warn(`Exchange rate refresh failed: ${error.message}`);
      }
    });
  }

  /** What the last polls found, per chain — for the admin page. */
  lastStatus(): ChainPollStatus[] {
    return CHAIN_IDS.map(
      (chain) =>
        this.status.get(chain) ?? {
          chain,
          lastPolledAt: null,
          lastError: null,
          transfersSeen: 0,
          watching: false,
        },
    );
  }

  private adapter(): CryptoAdapter | null {
    try {
      return this.orchestrator.getAdapter(RAILS.CRYPTO) as CryptoAdapter;
    } catch {
      return null;
    }
  }

  async poll(now = new Date()): Promise<PollReport> {
    const report: PollReport = { ranAt: now.toISOString(), resumed: 0, expired: 0, chains: [] };
    const settings = await loadCryptoSettings(this.prisma);
    const adapter = this.adapter();
    if (!settings?.isActive || !adapter) return report;

    report.resumed = await this.resume(adapter);

    report.expired = await this.expire(adapter, now, settings.lateGraceHours);

    const targets = await adapter.ledger.watchList();
    const watched = new Set<ChainId>();

    for (const target of targets) {
      const chain = CHAINS[target.chain];
      const tokenInfo = chain?.tokens[target.token as keyof typeof chain.tokens];
      const watcher = chain ? watcherFor(target.chain, settings, { anyWallet: true }) : null;
      if (!chain || !tokenInfo || !watcher) {
        this.record(target.chain, {
          error: `No way to watch ${target.chain}: check its API settings`,
          seen: 0,
        });
        continue;
      }
      watched.add(target.chain);

      const since = new Date(target.since.getTime() - LOOKBACK_SLACK_MS);
      const cursor = this.cursorFor(target.chain, target.token, target.receiverAddress);
      try {
        const transfers = await watcher.incoming({
          receiver: target.receiverAddress,
          token: target.token,
          contractAddress: tokenInfo.contractAddress,
          decimals: tokenInfo.decimals,
          requiredConfirmations: chain.confirmations,
          since,
          finalTxHashes: await adapter.ledger.finalTxHashes(target.chain, since),
          cursor,
        });

        for (const transfer of transfers) {
          const result = await adapter.ingest(transfer, 'watcher');
          if (!result.phase && !result.created) continue;
          const event = adapter.eventFor(result);
          await this.webhooks.storeWebhookEvent(
            RAILS.CRYPTO,
            event.webhookId as string,
            event.eventType,
            event.entityId,
            event.payload,
          );
        }
        // Only now: a scanner that saved its place before these were recorded
        // would never read their blocks again if the process stopped here.
        await cursor.commit();
        this.record(target.chain, { error: null, seen: transfers.length });
      } catch (error: any) {
        // One chain's API being down must not stop the others being watched.
        this.logger.warn(
          `Crypto watcher: ${target.chain} ${target.token} poll failed: ${error.message}`,
        );
        this.record(target.chain, { error: error.message, seen: 0 });
      }
    }

    for (const chain of CHAIN_IDS) {
      const current = this.status.get(chain);
      if (current) current.watching = watched.has(chain);
    }
    report.chains = this.lastStatus();
    return report;
  }

  /**
   * Close invoices past deadline and grace, and expire the payment each one
   * was for — the transition that ends the order and gives back a promo code
   * it consumed. Only an intent still waiting for money: one a transfer has
   * reached is left for that transfer to settle.
   */
  private async expire(adapter: CryptoAdapter, now: Date, graceHours: number): Promise<number> {
    const expired = await adapter.ledger.expireStale(now, graceHours);
    for (const invoice of expired) {
      const intent = await this.prisma.paymentIntent.findFirst({
        where: { providerIntentId: invoice.invoiceId, rail: RAILS.CRYPTO, status: 'created' },
      });
      if (!intent) continue;
      try {
        await this.orchestrator.applyStateTransition(intent.id, 'expired');
      } catch (error: any) {
        this.logger.warn(`Could not expire crypto intent ${intent.id}: ${error.message}`);
      }
    }
    if (expired.length) this.logger.log(`Expired ${expired.length} unpaid crypto invoice(s)`);
    return expired.length;
  }

  /**
   * Finish payments a stopped process left half way.
   *
   * What it looks for is a state, not a log of what failed: a transfer
   * recorded as final and matched to an invoice, whose payment is still
   * unsettled, with no `final` event stored for it. That is every point the
   * process can stop at after the transfer's row exists — the invoice not yet
   * marked paid, the transfer not yet on the payment, the event not yet
   * stored. (Stored but not queued is the webhook recovery sweep's.)
   *
   * Each step is conditional or keyed, so repeating one changes nothing: the
   * invoice is marked paid only while it is not, the payment is given the
   * transfer only while it does not have it, and the event has one row per
   * transfer by the unique (rail, webhook id). Two resumes at once therefore
   * store one event, and the processor settles one event once. Nothing here
   * marks an order paid or grants anything.
   */
  async resume(adapter: CryptoAdapter | null = this.adapter()): Promise<number> {
    if (!adapter) return 0;
    const stranded = await this.prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      SELECT t.id
        FROM billing.crypto_transfers t
        JOIN billing.crypto_invoices i ON i.id = t.invoice_id AND i.tx_hash = t.tx_hash
        JOIN billing.payment_intents p ON p.provider_intent_id = i.invoice_id AND p.rail = ${RAILS.CRYPTO}
       WHERE t.status = 'matched'
         AND t.is_final
         AND p.status::text IN (${Prisma.join(UNSETTLED_INTENT_STATUSES)})
         AND NOT EXISTS (
               SELECT 1 FROM billing.webhook_events w
                WHERE w.rail = ${RAILS.CRYPTO}
                  AND w.webhook_id = 'crypto_' || t.chain || '_' || t.tx_hash || '_final')
       ORDER BY t.created_at
       LIMIT ${RESUME_BATCH}
    `);

    let resumed = 0;
    for (const { id } of stranded) {
      try {
        if (await this.finish(adapter, id)) resumed++;
      } catch (error: any) {
        // Left as it is; the next poll finds it again.
        this.logger.warn(`Could not resume crypto transfer ${id}: ${error.message}`);
      }
    }
    if (resumed) this.logger.warn(`Resumed ${resumed} crypto payment(s) left half way`);
    return resumed;
  }

  private async finish(adapter: CryptoAdapter, transferId: string): Promise<boolean> {
    const settled = await adapter.ledger.settleFinal(transferId);
    if (!settled) return false;
    const { transfer, invoice } = settled;

    const intent = await this.prisma.paymentIntent.findFirst({
      where: { providerIntentId: invoice.invoiceId, rail: RAILS.CRYPTO },
    });
    if (!intent || !UNSETTLED_INTENT_STATUSES.includes(intent.status)) return false;

    const attached = (intent.snapshot as Record<string, any> | null)?.observedTransfer;
    if (attached?.txHash !== transfer.txHash || attached?.isFinal !== true) {
      await adapter.attach(invoice, {
        chain: transfer.chain,
        txHash: transfer.txHash,
        from: transfer.fromAddress,
        to: transfer.toAddress,
        token: transfer.token,
        amount: transfer.amountRaw,
        confirmations: transfer.confirmations,
        isFinal: true,
        // An admin's attribution stays one: it is trusted for the amount.
        ...(transfer.resolvedBy ? { manual: true, resolvedBy: transfer.resolvedBy } : {}),
      });
    }

    const event = adapter.eventFor({ transfer, invoice, phase: 'final', created: false });
    await this.webhooks.storeWebhookEvent(
      RAILS.CRYPTO,
      event.webhookId as string,
      event.eventType,
      event.entityId,
      event.payload,
    );
    return true;
  }

  /**
   * Where a block-scanning watcher resumes for this network, token and wallet.
   * `set` only notes the block; `commit` writes it, once the transfers read up
   * to it are recorded.
   */
  private cursorFor(chain: ChainId, token: string, receiver: string) {
    const id = { chain, token, receiverKey: receiverKey(chain, receiver) };
    let pending: bigint | null = null;
    return {
      get: async () => {
        const row = await this.prisma.cryptoScanCursor.findUnique({
          where: { chain_token_receiverKey: id },
        });
        return row ? row.lastBlock : null;
      },
      set: async (lastBlock: bigint) => {
        pending = lastBlock;
      },
      commit: async () => {
        if (pending === null) return;
        const lastBlock = pending;
        pending = null;
        await this.prisma.cryptoScanCursor.upsert({
          where: { chain_token_receiverKey: id },
          create: { ...id, lastBlock },
          update: { lastBlock },
        });
      },
    };
  }

  private record(chain: ChainId, result: { error: string | null; seen: number }): void {
    const previous = this.status.get(chain);
    this.status.set(chain, {
      chain,
      lastPolledAt: new Date().toISOString(),
      lastError: result.error,
      transfersSeen: result.error ? (previous?.transfersSeen ?? 0) : result.seen,
      watching: true,
    });
  }
}

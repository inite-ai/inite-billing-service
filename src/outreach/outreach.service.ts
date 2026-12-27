import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { PrismaService } from '../common/services/prisma.service';
import { NotificationsService, NotificationCategory } from '../notifications/notifications.service';
import { UserContactService } from '../notifications/user-contact.service';
import { SendingSettingsService } from '../notifications/sending-settings.service';
import { FunnelService } from '../funnel/funnel.service';
import { renderTemplate, TemplateLocale } from '../notifications/templates';
import { OutreachGeneratorService } from './outreach-generator.service';
import { OutreachContextReader } from './outreach-context';
import { OutreachState } from './outreach-state';
import { resolveFrontendUrl } from '../common/config/frontend-url';

const OUTCOME_WINDOW_DAYS = 14;

/**
 * The queue's id for a trigger: the trigger key, percent-encoded.
 *
 * Trigger keys are built with colons (`dunning:<subscription>:<ISO date>:d1`),
 * and BullMQ refuses a custom job id that contains one ("Custom Id cannot
 * contain :"; only an id of exactly three colon-separated parts gets through,
 * for old repeatable jobs). Every `add` threw, after the row was written, so
 * no outreach message was ever processed. Encoding keeps one id per key —
 * two different keys cannot encode to the same id — so a trigger still has at
 * most one job, on top of the unique `triggerKey` in the database.
 */
export function outreachJobId(triggerKey: string): string {
  return encodeURIComponent(triggerKey);
}

/**
 * Outreach messages from trigger to outcome: queued once per trigger key,
 * sent by `processOne`, attributed by the hourly sweep. Whether the reason
 * to write still holds and how it ended is read by `outreach-state`; what the
 * message may say is gathered by `outreach-context`.
 */
@Injectable()
export class OutreachService {
  private readonly logger = new Logger(OutreachService.name);
  private readonly state: OutreachState;
  private readonly context: OutreachContextReader;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly notificationsService: NotificationsService,
    private readonly userContactService: UserContactService,
    private readonly funnelService: FunnelService,
    private readonly generator: OutreachGeneratorService,
    private readonly settings: SendingSettingsService,
    @InjectQueue('outreach') private readonly outreachQueue: Queue,
  ) {
    this.state = new OutreachState(prisma);
    this.context = new OutreachContextReader(prisma, () => this.frontendUrl());
  }

  /**
   * The runtime setting OUTREACH_ENABLED. Throws when it cannot be read at
   * all: the sweep waits for its next run and a queued message is retried.
   */
  enabled(): Promise<boolean> {
    return this.settings.outreachEnabled();
  }

  get maxPerUser7d(): number {
    const parsed = Number(this.config.get('OUTREACH_MAX_PER_USER_7D'));
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 3;
  }

  private frontendUrl(): string {
    return resolveFrontendUrl(this.config);
  }

  /**
   * Create the OutreachMessage row (idempotent via unique triggerKey) and
   * enqueue processing. Safe across cron re-runs and multiple instances.
   */
  async enqueue(input: {
    trigger: string;
    triggerKey: string;
    userId: string;
    step?: number;
    funnelEventId?: string;
    orderId?: string;
    subscriptionId?: string;
  }): Promise<boolean> {
    let outreachId: string;
    try {
      const row = await this.prisma.outreachMessage.create({
        data: {
          userId: input.userId,
          trigger: input.trigger,
          step: input.step ?? 0,
          triggerKey: input.triggerKey,
          funnelEventId: input.funnelEventId ?? null,
          orderId: input.orderId ?? null,
          subscriptionId: input.subscriptionId ?? null,
          locale: 'en', // resolved from contact at processing time
          status: 'pending',
        },
      });
      outreachId = row.id;
    } catch (error: any) {
      if (error?.code === 'P2002') return false; // already enqueued — idempotent
      throw error;
    }

    await this.outreachQueue.add(
      'process',
      { outreachId },
      { jobId: outreachJobId(input.triggerKey) },
    );
    return true;
  }

  /** Full trigger → generate → send pipeline (called by the queue processor). */
  async processOne(outreachId: string): Promise<void> {
    const outreach = await this.prisma.outreachMessage.findUnique({
      where: { id: outreachId },
    });
    if (!outreach || outreach.status !== 'pending') return;

    // Kill switch re-check (the scheduler also checks; an operator can turn it off between)
    if (!(await this.enabled())) {
      await this.skip(outreachId, 'kill_switch');
      return;
    }

    // Re-validate the trigger is still unresolved
    const stillRelevant = await this.state.isStillRelevant(outreach);
    if (!stillRelevant) {
      await this.skip(outreachId, 'resolved');
      return;
    }

    const contact = await this.userContactService.getContact(outreach.userId);
    const locale: TemplateLocale =
      contact?.locale === 'ru'
        ? 'ru'
        : // Templates are in two languages; a Portuguese or Spanish reader gets English.
          contact?.locale
          ? 'en'
          : this.config.get('OUTREACH_DEFAULT_LOCALE') === 'ru'
            ? 'ru'
            : 'en';

    // Rate cap applies to marketing triggers only; dunning is transactional
    if (outreach.trigger !== 'dunning') {
      const recentCount = await this.prisma.outreachMessage.count({
        where: {
          userId: outreach.userId,
          status: 'sent',
          sentAt: { gte: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000) },
        },
      });
      if (recentCount >= this.maxPerUser7d) {
        await this.skip(outreachId, 'rate_capped');
        return;
      }
    }

    const context = await this.context.gatherContext(outreach, locale);

    // Generate via Claude; fall back to the static template on any failure
    let subject: string;
    let body: string;
    let source: 'llm' | 'template';
    let model: string | null = null;
    let inputTokens: number | null = null;
    let outputTokens: number | null = null;

    try {
      const generated = await this.generator.generate(context.llmContext);
      subject = generated.subject;
      body = generated.body.replace(/\{\{cta_url\}\}/g, context.ctaUrl);
      source = 'llm';
      model = generated.model;
      inputTokens = generated.inputTokens ?? null;
      outputTokens = generated.outputTokens ?? null;
    } catch (error: any) {
      this.logger.warn(
        `LLM generation failed for ${outreach.triggerKey}, using template: ${error.message}`,
      );
      const rendered = renderTemplate(outreach.trigger, locale, context.templateParams);
      subject = rendered.subject;
      body = rendered.text;
      source = 'template';
    }

    const notifications = await this.notificationsService.notify({
      userId: outreach.userId,
      type: outreach.trigger as NotificationCategory,
      channels: ['in_app', 'email'],
      title: subject,
      body,
      metadata: {
        outreachId: outreach.id,
        triggerKey: outreach.triggerKey,
        locale,
        ctaUrl: context.ctaUrl,
        ctaLabel: context.templateParams.ctaLabel,
      },
    });

    const inApp = notifications.find((n) => n.channel === 'in_app');
    const email = notifications.find((n) => n.channel === 'email');

    // Keep the /admin/funnel kanban hasFollowUp badge working
    try {
      await this.funnelService.track({
        userId: outreach.userId,
        eventType: 'follow_up_sent',
        stage: 'churned',
        orderId: outreach.orderId ?? undefined,
        properties: { trigger: outreach.trigger, outreachId: outreach.id },
      });
    } catch (error: any) {
      this.logger.warn(`follow_up_sent tracking failed: ${error.message}`);
    }

    await this.prisma.outreachMessage.update({
      where: { id: outreachId },
      data: {
        status: 'sent',
        sentAt: new Date(),
        locale,
        subject,
        body,
        source,
        model,
        inputTokens,
        outputTokens,
        inAppNotificationId: inApp?.id ?? null,
        emailNotificationId: email?.id ?? null,
      },
    });

    this.logger.log(
      JSON.stringify({
        event: 'outreach_sent',
        outreachId,
        trigger: outreach.trigger,
        source,
        locale,
      }),
    );
  }

  private async skip(outreachId: string, reason: string): Promise<void> {
    await this.prisma.outreachMessage.update({
      where: { id: outreachId },
      data: { status: 'skipped', skipReason: reason },
    });
  }

  /** Hourly conversion/outcome attribution for sent outreach. */
  @Cron(CronExpression.EVERY_HOUR)
  async sweepOutcomes(): Promise<number> {
    const candidates = await this.prisma.outreachMessage.findMany({
      where: {
        status: 'sent',
        outcome: null,
        sentAt: {
          gte: new Date(Date.now() - OUTCOME_WINDOW_DAYS * 86_400_000),
        },
      },
      take: 500,
    });

    let updated = 0;
    for (const outreach of candidates) {
      const outcome = await this.state.resolveOutcome(outreach);
      if (outcome) {
        await this.prisma.outreachMessage.update({
          where: { id: outreach.id },
          data: {
            outcome,
            ...(outcome === 'converted' || outcome === 'resolved'
              ? { convertedAt: new Date() }
              : {}),
          },
        });
        updated++;
      }
    }

    // Anything older than the window without an outcome is closed as 'none'
    const expired = await this.prisma.outreachMessage.updateMany({
      where: {
        status: 'sent',
        outcome: null,
        sentAt: {
          lt: new Date(Date.now() - OUTCOME_WINDOW_DAYS * 86_400_000),
        },
      },
      data: { outcome: 'none' },
    });

    if (updated > 0 || expired.count > 0) {
      this.logger.log(`Outcome sweep: ${updated} attributed, ${expired.count} closed as none`);
    }
    return updated;
  }
}

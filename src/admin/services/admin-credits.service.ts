import { Injectable } from '@nestjs/common';
import { CreditsService } from '../../credits/credits.service';
import { SecurityEventsService } from '../../security-events/security-events.service';

/**
 * An operator's correction of a customer's credits. The adjustment and the
 * record of who made it (`credits.adjusted_by_operator`) are written in one
 * transaction: neither exists without the other. The operator's own wording
 * of the reason stays on the ledger row and is not copied into the record.
 */
@Injectable()
export class AdminCreditsService {
  constructor(
    private readonly credits: CreditsService,
    private readonly securityEvents: SecurityEventsService,
  ) {}

  adjust(data: { userId: string; serviceId?: string; amount: number; description: string }) {
    return this.credits.adminAdjust({
      ...data,
      withinAdjustment: (tx) =>
        this.securityEvents.recordChange(
          {
            event: 'credits.adjusted_by_operator',
            targetId: data.userId,
            details: { amount: data.amount, serviceId: data.serviceId ?? null },
          },
          tx,
        ),
    });
  }
}

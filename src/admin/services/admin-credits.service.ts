import { Injectable } from '@nestjs/common';
import { CreditsService } from '../../credits/credits.service';
import { SecurityEventsService } from '../../security-events/security-events.service';

/**
 * An operator's correction of a customer's credits. The adjustment and the
 * record of who made it (`credits.adjusted_by_operator`) are written in one
 * transaction: neither exists without the other. The operator's own wording
 * of the reason stays on the ledger row and is not copied into the record.
 *
 * Every way an operator has of correcting credits comes through here: the
 * admin route, and the assistant's `adjust_credits` action once the operator
 * has confirmed it (`via: 'assistant'`). The ledger's own `adminAdjust`
 * writes no record, so a caller that goes to it directly leaves none.
 */
@Injectable()
export class AdminCreditsService {
  constructor(
    private readonly credits: CreditsService,
    private readonly securityEvents: SecurityEventsService,
  ) {}

  adjust(data: {
    userId: string;
    serviceId?: string;
    amount: number;
    description: string;
    /** The surface the operator confirmed it on, when it is not the admin route. */
    via?: 'assistant';
  }) {
    const { via, ...adjustment } = data;
    return this.credits.adminAdjust({
      ...adjustment,
      withinAdjustment: (tx) =>
        this.securityEvents.recordChange(
          {
            event: 'credits.adjusted_by_operator',
            targetId: data.userId,
            details: {
              amount: data.amount,
              serviceId: data.serviceId ?? null,
              ...(via ? { via } : {}),
            },
          },
          tx,
        ),
    });
  }
}

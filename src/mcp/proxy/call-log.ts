import { Logger } from '@nestjs/common';
import { PrismaService } from '../../common/services/prisma.service';

/** The gateway's log of calls, one row for every outcome. */
export class CallLog {
  constructor(
    private readonly prisma: PrismaService,
    private readonly logger: Logger,
  ) {}

  /**
   * The call log is the operator's revenue report and the customer's receipt,
   * so it is written for every outcome — including the ones nobody paid for.
   * Never allowed to fail the call it describes.
   */
  async record(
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

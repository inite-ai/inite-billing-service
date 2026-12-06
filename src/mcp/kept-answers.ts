import { Logger } from '@nestjs/common';
import { canSeal, openText, sealText } from '../common/key-seal';
import * as paid from './paid-calls';

/** An answer larger than this is not kept: its key is refused as before. */
export const KEPT_ANSWER_MAX_BYTES = 256 * 1024;

const PURPOSE = 'mcp-kept-answer';

export type KeptCall = { serverId: string; userId: string; key: string; digest: string };

interface Rows {
  mcpKeptAnswer: {
    findUnique(args: object): Promise<any>;
    upsert(args: object): Promise<any>;
    deleteMany(args: object): Promise<{ count: number }>;
  };
}

/**
 * The answers of paid tool calls, kept for as long as their keys are
 * remembered.
 *
 * A key pays for one call, once, and a second request under it runs nothing.
 * Without the answer that leaves a caller who lost the first response paid up
 * and empty-handed, and an agent in that place pays again under a new key. So
 * the answer the caller was charged for is kept and given again, to the same
 * caller, for the same call, marked `replayed`. The tool does not run again:
 * these are the bytes of the first answer.
 *
 * Kept sealed, bound to the row, and only while a seal secret is set: a tool's
 * answer is the customer's data and does not sit readable in a dump. Keeping
 * never fails a call: an answer that could not be kept is a key refused with
 * `key_used`, as it was before.
 */
export class KeptAnswers {
  private readonly logger = new Logger(KeptAnswers.name);

  constructor(private readonly prisma: Rows) {}

  private context(call: KeptCall): string {
    return [call.serverId, call.userId, call.key, call.digest].join('\n');
  }

  /** Keep the answer a caller was charged for, until `lifetime` seconds from now. */
  async keep(
    call: KeptCall,
    answer: { body: string; contentType: string },
    lifetime: number,
  ): Promise<boolean> {
    try {
      if (!canSeal()) return false;
      if (Buffer.byteLength(answer.body) > KEPT_ANSWER_MAX_BYTES) return false;
      const row = {
        callDigest: call.digest,
        contentType: answer.contentType.slice(0, 120),
        sealed: sealText(answer.body, PURPOSE, this.context(call)),
        expiresAt: new Date(Date.now() + lifetime * 1000),
      };
      await this.prisma.mcpKeptAnswer.upsert({
        where: {
          mcpServerId_userId_idempotencyKey: {
            mcpServerId: call.serverId,
            userId: call.userId,
            idempotencyKey: call.key,
          },
        },
        create: {
          mcpServerId: call.serverId,
          userId: call.userId,
          idempotencyKey: call.key,
          ...row,
        },
        // A key is charged once, so a second answer under it is the same call
        // charged in a race; the first answer stays.
        update: {},
      });
      return true;
    } catch (error: any) {
      this.logger.warn(`Could not keep the answer of a paid call: ${error?.message}`);
      return false;
    }
  }

  /** The kept answer of this very call, for the request that asks now; null if there is none. */
  async find(
    call: KeptCall,
    id: unknown,
  ): Promise<{ status: number; contentType: string; body: string } | null> {
    try {
      const row = await this.prisma.mcpKeptAnswer.findUnique({
        where: {
          mcpServerId_userId_idempotencyKey: {
            mcpServerId: call.serverId,
            userId: call.userId,
            idempotencyKey: call.key,
          },
        },
      });
      if (!row || row.callDigest !== call.digest) return null;
      if (new Date(row.expiresAt).getTime() <= Date.now()) return null;
      const body = paid.replay(openText(row.sealed, PURPOSE, this.context(call)), id);
      return body ? { status: 200, contentType: row.contentType, body } : null;
    } catch (error: any) {
      this.logger.warn(`Could not read a kept answer: ${error?.message}`);
      return null;
    }
  }

  /** Delete what is past its time. */
  async sweep(now = new Date()): Promise<number> {
    const { count } = await this.prisma.mcpKeptAnswer.deleteMany({
      where: { expiresAt: { lt: now } },
    });
    return count;
  }
}

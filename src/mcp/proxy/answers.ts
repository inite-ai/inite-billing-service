import { Logger } from '@nestjs/common';
import { PrismaService } from '../../common/services/prisma.service';
import { McpCaller } from '../mcp-tools.service';
import * as paid from '../paid-calls';
import { KeptAnswers } from '../kept-answers';
import { McpX402Calls, X402_PAYMENT, validCallKey } from '../mcp-x402-calls';
import { CallLog } from './call-log';
import { GatewaySettings } from './settings';
import { CallInfo, ProxiedResponse } from './types';

/** The answers of charged calls: kept, given again, and looked up by key. */
export class Answers {
  private keptAnswers?: KeptAnswers;

  constructor(
    private readonly prisma: PrismaService,
    private readonly settings: GatewaySettings,
    private readonly log: CallLog,
    private readonly logger: Logger,
    private readonly x402Calls?: McpX402Calls,
  ) {}

  // Never forward or bill a lookup, even if this seller has disabled recovery.
  async lookup(
    server: { id: string; pricingMode: string },
    caller: McpCaller,
    payload: any,
  ): Promise<ProxiedResponse> {
    const { id, params } = payload;
    const key = params?.operationKey;
    const meta = params?._meta;
    const reply = (body: string) => ({ status: 200, contentType: 'application/json', body });
    if (!this.settings.lookupEnabled(server) || !this.x402Calls) {
      return reply(
        JSON.stringify({
          jsonrpc: '2.0',
          id: id ?? null,
          error: { code: -32601, message: 'Method not found' },
        }),
      );
    }
    if (
      typeof key !== 'string' ||
      !validCallKey(key) ||
      !meta?.[paid.CLIENT_CAPABILITIES]?.extensions?.[paid.CALL_OUTCOME] ||
      meta[paid.PROTOCOL_VERSION] !== paid.MCP_VERSION ||
      X402_PAYMENT in meta ||
      paid.PAID_CALLS in meta ||
      Object.keys(params).some((k) => k !== 'operationKey' && k !== '_meta')
    ) {
      return reply(paid.invalidPayment(id, 'Lookup takes operationKey and MCP metadata only.'));
    }
    const call = { method: paid.GET_OUTCOME, toolName: null, started: Date.now() };
    // The logical source is the current confirmed call and its retained answer.
    // A completed point read says nothing about prior records or late writes.
    const digest = await this.x402Calls.settledDigest(server.id, caller.userId, key).catch(() => {
      this.logger.warn('Could not read the settlement for an MCP lookup');
      return undefined;
    });
    const read = digest
      ? await this.keptAnswer(server, caller, call, key, digest, id)
      : { answer: null, exhausted: digest === null };
    return reply(paid.outcome(id, { key, exhausted: read.exhausted, body: read.answer?.body }));
  }

  /**
   * The answer of a charged call, if it was kept: given again to the caller
   * who repeats that call under its key. Nothing runs and nothing is charged.
   * Only the lookup reports read coverage. Paid retries use the answer alone.
   */
  async keptAnswer(
    server: any,
    caller: McpCaller,
    call: CallInfo,
    key: string,
    digest: string,
    id: unknown,
  ): Promise<{ answer: ProxiedResponse | null; exhausted: boolean }> {
    if (!this.settings.keepsAnswers()) return { answer: null, exhausted: false };
    this.keptAnswers ??= new KeptAnswers(this.prisma as any);
    const kept = await this.keptAnswers.find(
      { serverId: server.id, userId: caller.userId, key, digest },
      id,
    );
    if (!kept.answer) return kept;
    await this.log.record(server.id, caller.userId, call.method, call.toolName, {
      outcome: 'replayed',
      detail: 'kept answer given again',
      latencyMs: Date.now() - call.started,
    });
    return kept;
  }

  /** Keep the answer a caller was just charged for. Never fails the call. */
  async keepAnswer(
    server: any,
    caller: McpCaller,
    key: string,
    digest: string,
    response: ProxiedResponse,
  ): Promise<void> {
    if (!this.settings.keepsAnswers()) return;
    this.keptAnswers ??= new KeptAnswers(this.prisma as any);
    await this.keptAnswers.keep(
      { serverId: server.id, userId: caller.userId, key, digest },
      { body: response.body, contentType: response.contentType },
      this.settings.keyLifetime(),
    );
  }
}

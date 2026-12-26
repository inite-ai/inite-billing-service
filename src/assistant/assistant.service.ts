import { Injectable, Inject, Logger, BadRequestException } from '@nestjs/common';
import { randomUUID } from 'crypto';
import Anthropic from '@anthropic-ai/sdk';
import { sse, sseDone } from './stream-protocol';
import { PrismaService } from '../common/services/prisma.service';
import { ANTHROPIC_CLIENT } from '../common/anthropic/anthropic.constants';
import { AnthropicConfigService } from '../common/anthropic/anthropic-config.service';
import { ConversationsService } from '../conversations/conversations.service';
import { FunnelService } from '../funnel/funnel.service';
import { PromoCodesService } from '../promo-codes/promo-codes.service';
import { ProductSearchService } from '../rag/product-search.service';
import { RecommendationsService } from '../recommendations/recommendations.service';
import { ActionRegistryService } from './actions/action-registry';
import { AssistantActionsService } from './actions/assistant-actions.service';
import { ASSISTANT_MESSAGE_MAX_LENGTH } from './dto/assistant.dto';
import { buildMessages, SYSTEM_PROMPT } from './assistant-messages';
import { AssistantReadTools } from './assistant-read-tools';
import { readToolSchemas } from './assistant-tool-schemas';

/** The model tokens one chat turn used, over all its steps. */
export interface AssistantTurnUsage {
  inputTokens: number;
  outputTokens: number;
}

@Injectable()
export class AssistantService {
  private readonly logger = new Logger(AssistantService.name);
  private readonly readTools: AssistantReadTools;

  constructor(
    private readonly prisma: PrismaService,
    private readonly conversationsService: ConversationsService,
    private readonly funnelService: FunnelService,
    private readonly promoCodesService: PromoCodesService,
    private readonly productSearchService: ProductSearchService,
    private readonly recommendationsService: RecommendationsService,
    private readonly actionRegistry: ActionRegistryService,
    private readonly actionsService: AssistantActionsService,
    private readonly anthropicConfig: AnthropicConfigService,
    @Inject(ANTHROPIC_CLIENT) private readonly client: Anthropic,
  ) {
    this.readTools = new AssistantReadTools(
      prisma,
      funnelService,
      promoCodesService,
      productSearchService,
      recommendationsService,
    );
  }

  private logAiEvent(event: Record<string, unknown>): void {
    this.logger.log(JSON.stringify({ ts: new Date().toISOString(), ...event }));
  }

  /** Fire-and-forget tool-call telemetry — must never break a chat turn. */
  private recordToolCall(data: {
    conversationId: string;
    userId: string;
    toolName: string;
    args: any;
    resultPreview: string;
    isError: boolean;
    durationMs: number;
    iteration: number;
  }): void {
    void this.prisma.assistantToolCall
      .create({
        data: { ...data, model: this.anthropicConfig.model },
      })
      .catch((error: any) => this.logger.warn(`Tool-call log failed: ${error.message}`));
  }

  /**
   * One chat turn as a stream of SSE chunks. `onUsage` is told the model
   * tokens the turn used once it ends, however it ends (a turn that fails
   * half way has still been paid for); what it throws is logged, not raised.
   */
  async *chat(
    userId: string,
    message: string,
    conversationId?: string,
    roles: string[] = [],
    onUsage?: (usage: AssistantTurnUsage) => void | Promise<void>,
  ): AsyncGenerator<string> {
    const usage: AssistantTurnUsage = { inputTokens: 0, outputTokens: 0 };
    try {
      yield* this.chatTurn(userId, message, conversationId, roles, usage);
    } finally {
      if (onUsage) {
        try {
          await onUsage(usage);
        } catch (error: any) {
          this.logger.warn(`Chat usage callback failed: ${error?.name ?? 'Error'}`);
        }
      }
    }
  }

  private async *chatTurn(
    userId: string,
    message: string,
    conversationId: string | undefined,
    roles: string[],
    usage: AssistantTurnUsage,
  ): AsyncGenerator<string> {
    // H3: Reject messages exceeding max length
    if (message.length > ASSISTANT_MESSAGE_MAX_LENGTH) {
      throw new BadRequestException(
        `Message exceeds maximum length of ${ASSISTANT_MESSAGE_MAX_LENGTH} characters`,
      );
    }

    // 1. Get or create conversation
    let conversation: any;
    if (conversationId) {
      // H2 fix: Filter by userId to prevent cross-user conversation access
      conversation = await this.prisma.conversation.findFirst({
        where: { id: conversationId, userId },
      });
    }
    if (!conversation) {
      conversation = await this.conversationsService.getOrCreate(userId, 'assistant');
    }

    yield sse({ type: 'start', messageId: randomUUID() });
    yield sse({
      type: 'data-conversation',
      data: { conversationId: conversation.id },
    });

    // 2. Save user message
    await this.conversationsService.addMessage(conversation.id, 'user', message);

    // 3. Load last 20 messages for context
    const history = await this.conversationsService.getMessages(conversation.id, 20);

    // 4. Build tools based on roles
    const tools = this.buildTools(roles);

    // 5. Build messages from history
    const messages = this.buildMessages(history, message);

    // 6. Multi-turn tool use loop (max 5 iterations)
    let currentMessages = messages;
    let fullText = '';
    const startedAt = Date.now();
    let iterations = 0;
    let toolCallCount = 0;
    const turnToolCalls: Array<{ id: string; name: string; input: any }> = [];
    const turnToolResults: Array<{
      toolUseId: string;
      isError: boolean;
      preview: string;
    }> = [];

    for (let step = 0; step < 5; step++) {
      yield sse({ type: 'start-step' });

      const stream = this.client.messages.stream({
        ...this.anthropicConfig.messageParams(),
        system: SYSTEM_PROMPT,
        messages: currentMessages,
        tools,
      });

      const toolUses: Array<{ id: string; name: string; input: any }> = [];
      let currentToolUse: { id: string; name: string; input: string } | null = null;
      let currentTextId: string | null = null;

      for await (const event of stream) {
        if (event.type === 'content_block_start' && event.content_block.type === 'text') {
          currentTextId = `t${step}-${event.index}`;
          yield sse({ type: 'text-start', id: currentTextId });
        }

        if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
          fullText += event.delta.text;
          yield sse({
            type: 'text-delta',
            id: currentTextId ?? `t${step}-${event.index}`,
            delta: event.delta.text,
          });
        }

        if (event.type === 'content_block_start' && event.content_block.type === 'tool_use') {
          currentToolUse = {
            id: event.content_block.id,
            name: event.content_block.name,
            input: '',
          };
          yield sse({
            type: 'tool-input-start',
            toolCallId: currentToolUse.id,
            toolName: currentToolUse.name,
          });
        }

        if (event.type === 'content_block_delta' && event.delta.type === 'input_json_delta') {
          if (currentToolUse) {
            currentToolUse.input += event.delta.partial_json;
            yield sse({
              type: 'tool-input-delta',
              toolCallId: currentToolUse.id,
              inputTextDelta: event.delta.partial_json,
            });
          }
        }

        if (event.type === 'content_block_stop') {
          if (currentToolUse) {
            let parsedInput = {};
            try {
              if (currentToolUse.input) {
                parsedInput = JSON.parse(currentToolUse.input);
              }
            } catch {
              // empty input is fine
            }
            toolUses.push({
              id: currentToolUse.id,
              name: currentToolUse.name,
              input: parsedInput,
            });
            yield sse({
              type: 'tool-input-available',
              toolCallId: currentToolUse.id,
              toolName: currentToolUse.name,
              input: parsedInput,
            });
            currentToolUse = null;
          } else if (currentTextId) {
            yield sse({ type: 'text-end', id: currentTextId });
            currentTextId = null;
          }
        }
      }

      const finalMessage = await stream.finalMessage();
      iterations = step + 1;
      usage.inputTokens += finalMessage.usage?.input_tokens ?? 0;
      usage.outputTokens += finalMessage.usage?.output_tokens ?? 0;

      if (finalMessage.stop_reason !== 'tool_use' || toolUses.length === 0) {
        yield sse({ type: 'finish-step' });
        break;
      }

      // Execute tool calls
      const toolResults: any[] = [];
      for (const toolUse of toolUses) {
        toolCallCount++;
        turnToolCalls.push(toolUse);
        const toolStartedAt = Date.now();

        try {
          const result = await this.executeTool(toolUse.name, toolUse.input, userId, roles, {
            conversationId: conversation.id,
            toolUseId: toolUse.id,
          });
          const serialized = JSON.stringify(result);
          toolResults.push({
            type: 'tool_result' as const,
            tool_use_id: toolUse.id,
            content: serialized.slice(0, 4000),
          });
          turnToolResults.push({
            toolUseId: toolUse.id,
            isError: false,
            preview: serialized.slice(0, 1000),
          });
          this.recordToolCall({
            conversationId: conversation.id,
            userId,
            toolName: toolUse.name,
            args: toolUse.input,
            resultPreview: serialized.slice(0, 1000),
            isError: false,
            durationMs: Date.now() - toolStartedAt,
            iteration: step,
          });
          // Action proposals get a dedicated data part for the confirm card UI
          if (result && typeof result === 'object' && result.pendingAction) {
            yield sse({
              type: 'data-action',
              data: result.pendingAction,
            });
          }
          // Browser gets a short preview only; the full result goes to the model
          yield sse({
            type: 'tool-output-available',
            toolCallId: toolUse.id,
            output: serialized.slice(0, 500),
          });
        } catch (error: any) {
          this.logger.error(`Tool ${toolUse.name} failed: ${error.message}`, error.stack);
          toolResults.push({
            type: 'tool_result' as const,
            tool_use_id: toolUse.id,
            content: JSON.stringify({ error: error.message }),
            is_error: true,
          });
          turnToolResults.push({
            toolUseId: toolUse.id,
            isError: true,
            preview: String(error.message).slice(0, 1000),
          });
          this.recordToolCall({
            conversationId: conversation.id,
            userId,
            toolName: toolUse.name,
            args: toolUse.input,
            resultPreview: String(error.message).slice(0, 1000),
            isError: true,
            durationMs: Date.now() - toolStartedAt,
            iteration: step,
          });
          yield sse({
            type: 'tool-output-error',
            toolCallId: toolUse.id,
            errorText: 'Tool execution failed',
          });
        }
      }

      yield sse({ type: 'finish-step' });

      // Add assistant response + tool results for next iteration
      currentMessages = [
        ...currentMessages,
        { role: 'assistant' as const, content: finalMessage.content },
        { role: 'user' as const, content: toolResults },
      ];
    }

    // 8. Save assistant message (before finish so the client learns the DB id)
    if (fullText) {
      const saved = await this.conversationsService.addMessage(
        conversation.id,
        'assistant',
        fullText,
        turnToolCalls.length > 0 ? turnToolCalls : undefined,
        turnToolResults.length > 0 ? turnToolResults : undefined,
      );
      yield sse({
        type: 'data-message-saved',
        data: { messageId: saved.id },
      });
    }

    this.logAiEvent({
      event: 'assistant_chat_turn',
      userId,
      conversationId: conversation.id,
      model: this.anthropicConfig.model,
      iterations,
      toolCallCount,
      durationMs: Date.now() - startedAt,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
    });

    yield sse({ type: 'finish' });
    yield sseDone();
  }

  async generateProductFeatures(data: {
    name: string;
    type: string;
    description?: string;
    creditsPerPeriod?: number;
    locale?: string;
  }): Promise<string[]> {
    const response = await this.client.messages.create({
      ...this.anthropicConfig.messageParams({ maxTokens: 500 }),
      messages: [
        {
          role: 'user',
          content: `Generate 5-7 short feature bullet points for a SaaS product.

Product name: ${data.name}
Product type: ${data.type}
${data.description ? `Description: ${data.description}` : ''}
${data.creditsPerPeriod ? `Included credits per period: ${data.creditsPerPeriod}` : ''}

Language: ${data.locale === 'ru' ? 'Russian' : 'English'}

Return ONLY a JSON array of strings, no other text. Each string should be a concise feature (3-8 words).
Example: ["Unlimited API calls", "Priority support", "Advanced analytics"]`,
        },
      ],
    });

    const text = response.content[0].type === 'text' ? response.content[0].text : '';
    const match = text.match(/\[[\s\S]*\]/);
    if (match) {
      return JSON.parse(match[0]);
    }
    return [];
  }

  private buildMessages(
    history: Array<{ role: string; content: string }>,
    currentMessage: string,
  ): Anthropic.MessageParam[] {
    return buildMessages(history, currentMessage);
  }

  private buildTools(roles: string[]): Anthropic.Tool[] {
    return [...readToolSchemas(roles), ...this.actionRegistry.toolsForRoles(roles)];
  }

  private async executeTool(
    name: string,
    args: any,
    userId: string,
    roles: string[],
    context: { conversationId: string; toolUseId: string },
  ): Promise<any> {
    const isAdmin = roles.includes('admin');

    // Action tools never execute directly — they create a pending proposal
    if (this.actionRegistry.has(name)) {
      const def = this.actionRegistry.get(name)!;
      if (def.scope === 'admin' && !isAdmin) {
        throw new Error('Admin access required');
      }
      const action = await this.actionsService.propose({
        toolName: name,
        rawParams: args,
        conversationId: context.conversationId,
        userId,
        toolUseId: context.toolUseId,
      });
      return {
        pendingAction: {
          id: action.id,
          toolName: action.toolName,
          summary: action.summary,
          params: action.params,
          status: action.status,
          expiresAt: action.expiresAt,
        },
        note: 'Awaiting user confirmation via UI button. Not executed.',
      };
    }

    return this.readTools.execute(name, args, userId, isAdmin);
  }
}

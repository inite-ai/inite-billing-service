import { Controller, Post, Body, Req, Res, UseGuards, Logger } from '@nestjs/common';
import { ApiTags, ApiOperation } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Request, Response } from 'express';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RolesGuard } from '../auth/guards/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { User, RequestUser } from '../auth/decorators/user.decorator';
import { AssistantService } from './assistant.service';
import { AssistantBudgetRefusal, AssistantBudgetService } from './assistant-budget.service';
import { ChatDto, GenerateFeaturesDto } from './dto/assistant.dto';
import {
  sse,
  sseDone,
  UI_MESSAGE_STREAM_HEADER,
  UI_MESSAGE_STREAM_VERSION,
} from './stream-protocol';
import { Access, Operator, Session } from '../common/access-policy';

@ApiTags('Assistant')
@Controller('v1/assistant')
@UseGuards(JwtAuthGuard)
@Throttle({ default: { limit: 10, ttl: 60000 } })
export class AssistantController {
  private readonly logger = new Logger(AssistantController.name);

  constructor(
    private readonly assistantService: AssistantService,
    private readonly budget: AssistantBudgetService,
  ) {}

  @Post('generate-features')
  @ApiOperation({ summary: 'Generate product features with AI (operator only)' })
  // The admin product form is the only caller: gated like /v1/admin/*.
  @UseGuards(RolesGuard)
  @Roles('admin')
  @Access(Operator())
  async generateFeatures(@Body() body: GenerateFeaturesDto) {
    return this.assistantService.generateProductFeatures(body);
  }

  @Post('chat')
  @ApiOperation({ summary: 'Chat with AI assistant (SSE streaming)' })
  @Access(Session(), { enforced: false })
  async chat(
    @User() user: RequestUser,
    @Req() req: Request,
    @Res() res: Response,
    @Body() body: ChatDto,
  ) {
    // Before the stream begins: a refusal is a problem document with a
    // status, which a stream that has started cannot give.
    try {
      await this.budget.admit(user, req.ip);
    } catch (error) {
      if (error instanceof AssistantBudgetRefusal) {
        res.setHeader('Retry-After', String(error.retryAfterSeconds));
      }
      throw error;
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.setHeader(UI_MESSAGE_STREAM_HEADER, UI_MESSAGE_STREAM_VERSION);

    try {
      for await (const chunk of this.assistantService.chat(
        user.userId,
        body.message,
        body.conversationId,
        user.roles || [],
        (usage) => this.budget.spend(user, usage.inputTokens + usage.outputTokens),
      )) {
        res.write(chunk);
      }
    } catch (error: any) {
      this.logger.error(`Chat error: ${error.message}`, error.stack);
      // The [DONE] terminator is mandatory even on errors, or useChat hangs
      res.write(
        sse({
          type: 'error',
          errorText: 'An error occurred processing your request.',
        }),
      );
      res.write(sseDone());
    }

    res.end();
  }
}

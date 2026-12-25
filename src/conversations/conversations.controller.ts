import {
  Controller,
  Get,
  Post,
  Param,
  Body,
  Query,
  UseGuards,
  HttpCode,
  HttpStatus,
  ForbiddenException,
} from '@nestjs/common';
import { ApiTags, ApiOperation } from '@nestjs/swagger';
import { JwtOrServiceGuard } from '../auth/guards/jwt-or-service.guard';
import { User, RequestUser } from '../auth/decorators/user.decorator';
import { ConversationsService } from './conversations.service';
import { publicApiValidation } from '../common/pipes/public-api-validation.pipe';
import { AddMessageDto, GetOrCreateConversationDto, SetFeedbackDto } from './dto/conversations.dto';
import { Access, Machine, Session } from '../common/access-policy';

@ApiTags('Conversations')
@Controller('v1/conversations')
@UseGuards(JwtOrServiceGuard)
export class ConversationsController {
  constructor(private readonly conversationsService: ConversationsService) {}

  @Post()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Get or create active conversation' })
  @Access(Session(), Machine({ credential: 'key' }), { enforced: false })
  async getOrCreate(
    @User() user: RequestUser,
    @Body(publicApiValidation()) body: GetOrCreateConversationDto,
  ) {
    const userId = user.isService && body.userId ? body.userId : user.userId;
    const mode = body.mode || 'user';
    // Stamped with the calling service so it can be scoped to it afterwards.
    return this.conversationsService.getOrCreate(userId, mode, user.serviceId ?? null);
  }

  @Get()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'List user conversations' })
  @Access(Session({ demo: 'read' }), Machine({ credential: 'key' }), { enforced: false })
  async listConversations(@User() user: RequestUser, @Query('userId') queryUserId?: string) {
    const userId = user.isService && queryUserId ? queryUserId : user.userId;
    return this.conversationsService.listConversations(userId, user);
  }

  @Post(':id/messages')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Add a message to conversation' })
  @Access(Session(), Machine({ credential: 'key' }), { enforced: false })
  async addMessage(
    @User() user: RequestUser,
    @Param('id') conversationId: string,
    @Body(publicApiValidation()) body: AddMessageDto,
  ) {
    // Ownership, for every caller. This used to run only for non-service
    // callers, so an API key reached any conversation on the platform.
    await this.conversationsService.requireAccess(conversationId, user);

    // M7 fix: Non-service callers can only send user messages
    const role = user.isService ? body.role : 'user';

    return this.conversationsService.addMessage(
      conversationId,
      role,
      body.content,
      body.toolCalls,
      body.toolResults,
    );
  }

  @Get(':id/messages')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Get conversation messages' })
  @Access(Session({ demo: 'read' }), Machine({ credential: 'key' }), { enforced: false })
  async getMessages(
    @User() user: RequestUser,
    @Param('id') conversationId: string,
    @Query('limit') limit?: string,
  ) {
    // Ownership, for every caller. This used to run only for non-service
    // callers, so an API key reached any conversation on the platform.
    await this.conversationsService.requireAccess(conversationId, user);

    return this.conversationsService.getMessages(
      conversationId,
      limit ? Math.min(parseInt(limit, 10), 100) : undefined,
    );
  }

  @Post(':id/resolve')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Resolve (close) a conversation' })
  @Access(Session(), Machine({ credential: 'key' }), { enforced: false })
  async resolveConversation(@User() user: RequestUser, @Param('id') conversationId: string) {
    return this.conversationsService.resolveConversation(conversationId, user);
  }

  @Post(':id/messages/:messageId/feedback')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Leave feedback on an assistant message' })
  @Access(Session(), Machine({ credential: 'key' }), { enforced: false })
  async setFeedback(
    @User() user: RequestUser,
    @Param('id') conversationId: string,
    @Param('messageId') messageId: string,
    @Body(publicApiValidation()) body: SetFeedbackDto,
  ) {
    // Ownership, for every caller. This used to run only for non-service
    // callers, so an API key reached any conversation on the platform.
    await this.conversationsService.requireAccess(conversationId, user);

    if (body.rating !== 'up' && body.rating !== 'down' && body.rating !== null) {
      throw new ForbiddenException('rating must be "up", "down" or null');
    }

    return this.conversationsService.setFeedback(
      conversationId,
      messageId,
      body.rating,
      typeof body.comment === 'string' ? body.comment.slice(0, 1000) : undefined,
    );
  }
}

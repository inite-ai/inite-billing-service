import { Controller, All, Param, Req, Res, UseFilters, UseGuards, Logger } from '@nestjs/common';
import { Request, Response } from 'express';
import { ApiTags, ApiExcludeEndpoint } from '@nestjs/swagger';
import { JwtOrServiceGuard } from '../auth/guards/jwt-or-service.guard';
import { User, RequestUser } from '../auth/decorators/user.decorator';
import { paidEnvelopeError } from './paid-envelope';
import { McpProxyService, mcpRequestHeaders } from './mcp-proxy.service';
import { McpCaller } from './mcp-tools.service';
import { McpGatewayChallengeFilter, McpGatewayResourceGuard } from './mcp-gateway-resource';
import { Access, Machine, Token } from '../common/access-policy';

/**
 * The billed front door to somebody else's MCP server.
 *
 * An agent points at `/mcp/s/<slug>` and speaks ordinary MCP; this
 * authenticates the caller, decides whether the call is paid for, forwards it
 * to the operator's own server, and meters what came back. The operator writes
 * no billing code and the agent needs no special client.
 *
 * A user token must have been issued for this gateway (or billing's /mcp):
 * McpGatewayResourceGuard, family MCP plan S5.
 */
@ApiTags('MCP')
@Controller('mcp/s')
@UseGuards(JwtOrServiceGuard, McpGatewayResourceGuard)
@UseFilters(McpGatewayChallengeFilter)
export class McpProxyController {
  private readonly logger = new Logger(McpProxyController.name);

  constructor(private readonly proxy: McpProxyService) {}

  @All(':slug')
  @ApiExcludeEndpoint()
  @Access(
    Token({ audience: 'mcp-gateway', subject: ['person', 'agent-for-person'] }),
    Token({ audience: 'mcp', scope: 'billing:account', subject: ['person', 'agent-for-person'] }),
    Machine({ credential: 'key' }),
    { enforced: false },
  )
  async handle(
    @Param('slug') slug: string,
    @User() user: RequestUser,
    @Req() req: Request,
    @Res() res: Response,
  ): Promise<void> {
    if (req.method !== 'POST') {
      res
        .status(405)
        .set('Allow', 'POST')
        .json({
          jsonrpc: '2.0',
          error: { code: -32000, message: 'This endpoint is stateless — use POST.' },
          id: null,
        });
      return;
    }

    const caller: McpCaller = {
      userId: user.userId,
      isService: Boolean(user.isService),
      serviceId: user.serviceId,
      roles: user.roles ?? [],
    };

    // Forwarded verbatim. Re-serialising would change bytes the upstream may
    // have opinions about, and this service has no reason to rewrite a message
    // it is only carrying.
    const rawBody = JSON.stringify(req.body ?? {});

    const headers = mcpRequestHeaders(req.headers);
    const envelopeError = paidEnvelopeError(req.body, headers);
    if (envelopeError) {
      res.status(400).json({ jsonrpc: '2.0', id: req.body?.id ?? null, error: envelopeError });
      return;
    }
    const answer = await this.proxy.handle(slug, caller, req.body, rawBody, headers);
    // An MCP answer is JSON or one SSE stream, nothing else. The upstream is
    // the operator's and it now sees the client's mcp-* headers, so the type
    // it claims is not trusted: this origin never serves the upstream's HTML.
    res.status(answer.status).setHeader('X-Content-Type-Options', 'nosniff');
    if (/^text\/event-stream\b/i.test(answer.contentType)) {
      // One SSE stream of JSON-RPC messages, relayed as bytes.
      res.setHeader('Content-Type', 'text/event-stream');
      res.end(Buffer.from(answer.body, 'utf8'));
      return;
    }
    // Anything else must be a JSON-RPC message: parsed and re-serialised, so
    // nothing the upstream sends is ever served as markup.
    let message: unknown;
    try {
      message = JSON.parse(answer.body);
    } catch {
      res.status(502).json({
        jsonrpc: '2.0',
        id: null,
        error: {
          code: -32603,
          message: 'The server behind this endpoint answered something other than JSON.',
        },
      });
      return;
    }
    res.json(message);
  }
}

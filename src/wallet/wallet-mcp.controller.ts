import { Controller, All, Get, Logger, Req, Res, UseGuards } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiExcludeEndpoint } from '@nestjs/swagger';
import type { Request, Response } from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { RequestUser, User } from '../auth/decorators/user.decorator';
import { AgentTokenGuard, walletResource } from './agent-token.guard';
import { limitsFromGrant, WALLET_SCOPE } from './agent-limits';
import { AgentPaymentsService } from './agent-payments.service';
import { SelfAgentWalletService } from './self-agent-wallet.service';
import { primaryIssuer } from '../auth/token-contract';
import { Access, Public, Token } from '../common/access-policy';
import { agentWalletServer } from './wallet-mcp-agent-server';
import { selfAgentWalletServer } from './wallet-mcp-self-server';

/**
 * The INITE wallet, spoken as MCP to AI agents (`/mcp/wallet`).
 *
 * Every request carries the agent's token for this resource (AgentTokenGuard);
 * the person and the agent come from it, never from tool arguments. Stateless,
 * like the billing MCP: a server per request.
 */
@Controller()
export class WalletMcpController {
  private readonly logger = new Logger(WalletMcpController.name);

  constructor(
    readonly payments: AgentPaymentsService,
    readonly agentWallets: SelfAgentWalletService,
    private readonly config: ConfigService,
  ) {}

  /** RFC 9728: where an agent gets a token for the wallet. */
  @Get(['.well-known/oauth-protected-resource/mcp/wallet'])
  @ApiExcludeEndpoint()
  @Access(Public())
  metadata(@Res() res: Response) {
    res
      .set('Access-Control-Allow-Origin', '*')
      .set('Cache-Control', 'public, max-age=3600')
      .json({
        resource: walletResource(this.config),
        resource_name: 'INITE wallet',
        authorization_servers: [primaryIssuer(this.config)],
        scopes_supported: [WALLET_SCOPE],
        bearer_methods_supported: ['header'],
        resource_documentation: 'https://billing.inite.ai/docs/wallet',
      });
  }

  @All('mcp/wallet')
  @UseGuards(AgentTokenGuard)
  @ApiExcludeEndpoint()
  // An agent for a person needs the wallet grant; an agent on its own identity
  // is asked for none, as AgentTokenGuard has it.
  @Access(
    Token({ audience: 'wallet-mcp', scope: 'wallet:pay', subject: ['agent-for-person'] }),
    Token({ audience: 'wallet-mcp', subject: ['agent'] }),
  )
  async handle(@User() user: RequestUser, @Req() req: Request, @Res() res: Response) {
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
    // AgentTokenGuard let in either an agent acting for a person (`act`) or
    // an agent on its own (its did:web as `sub`).
    const server = user.actor
      ? agentWalletServer(this, {
          ownerDid: user.userId,
          agentDid: user.actor,
          clientId: user.actorClientId ?? '',
          requested: limitsFromGrant(user.authorizationDetails),
        })
      : selfAgentWalletServer(this, user.userId);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error: any) {
      this.logger.error(`Wallet MCP request failed: ${error.message}`);
      if (!res.headersSent) {
        res
          .status(500)
          .json({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal error' }, id: null });
      }
    }
  }
}

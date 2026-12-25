import { Controller, Get, NotFoundException, Param, Res } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiExcludeEndpoint } from '@nestjs/swagger';
import { Response } from 'express';
import { PrismaService } from '../common/services/prisma.service';
import { gatewayResource } from './mcp-gateway-resource';
import { didDocument, signerOf } from './signed-terms';
import { Access, Public } from '../common/access-policy';

/**
 * Which key signs a server's offers and receipts: the did:web document of
 * `<gateway>/mcp/s/<slug>`. Public, like the gateway's other metadata: it is
 * what somebody who was shown a receipt checks the signature against.
 */
@Controller()
export class McpDidController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
  ) {}

  @Get('mcp/s/:slug/did.json')
  @ApiExcludeEndpoint()
  @Access(Public())
  async document(@Param('slug') slug: string, @Res() res: Response) {
    const server = /^[^\s"\\/]{1,64}$/.test(slug)
      ? await this.prisma.mcpServer.findUnique({
          where: { slug },
          select: { id: true, slug: true },
        })
      : null;
    const signer = server && signerOf(server.id, gatewayResource(this.config, server.slug));
    if (!signer) throw new NotFoundException('No signing key for this server');
    res
      .set('Access-Control-Allow-Origin', '*')
      .set('Cache-Control', 'public, max-age=300')
      .type('application/did+json')
      .send(JSON.stringify(didDocument(signer)));
  }
}

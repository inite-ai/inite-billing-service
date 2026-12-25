import { Logger } from '@nestjs/common';
import { assertPublicUrl } from '../../workers/ssrf-guard';
import { postToPinnedAddress } from '../../workers/pinned-post';
import { ProxiedResponse } from './types';

export const UPSTREAM_TIMEOUT_MS = 30_000;
/** An MCP response is JSON; a megabyte is already a generous tool result. */
const MAX_UPSTREAM_BODY = 1024 * 1024;

/** The operator's own server, as the gateway reaches it. */
export class Upstream {
  constructor(private readonly logger: Logger) {}

  /**
   * Send the request on to the operator's own server.
   *
   * The URL belongs to whoever registered the server, which makes it
   * attacker-controlled input: it goes through the same guard and address
   * pinning the outbox publisher uses, so a hostname cannot resolve public for
   * the check and to the metadata service for the connection.
   */
  async forward(
    server: any,
    rawBody: string,
    mcpHeaders: Record<string, string>,
  ): Promise<ProxiedResponse> {
    const guard = await assertPublicUrl(server.upstreamUrl);
    if (!guard.ok) {
      this.logger.error(
        `Refusing to forward to ${server.slug}: upstream ${server.upstreamUrl} is ${guard.reason}`,
      );
      return this.upstreamFailure('This server is misconfigured and cannot be reached.');
    }

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      // The client's MCP transport headers (MCP-Protocol-Version, and in
      // 2026-07-28 Mcp-Method / Mcp-Name): without them a conformant
      // upstream refuses every modern request (-32020).
      ...mcpHeaders,
      ...this.operatorHeaders(server.upstreamHeaders),
    };

    try {
      const result = await postToPinnedAddress({
        url: server.upstreamUrl,
        addresses: guard.addresses ?? [],
        headers,
        body: rawBody,
        timeoutMs: UPSTREAM_TIMEOUT_MS,
        captureBody: { maxBytes: MAX_UPSTREAM_BODY },
      });

      return {
        status: result.status,
        contentType: result.contentType || 'application/json',
        body: result.body ?? '',
      };
    } catch (error: any) {
      this.logger.warn(`Upstream ${server.slug} failed: ${error.message}`);
      return this.upstreamFailure('The server behind this endpoint did not answer.');
    }
  }

  /** Header values are operator-supplied; only strings are forwarded. */
  private operatorHeaders(raw: unknown): Record<string, string> {
    if (!raw || typeof raw !== 'object') return {};
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
      if (typeof value === 'string' && /^[A-Za-z0-9-]+$/.test(key)) out[key] = value;
    }
    return out;
  }

  private upstreamFailure(text: string): ProxiedResponse {
    return {
      status: 502,
      contentType: 'application/json',
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32603, message: text },
      }),
    };
  }
}

/**
 * The client's MCP transport headers, to carry to the upstream: every
 * `mcp-*` request header (MCP-Protocol-Version, Mcp-Method, Mcp-Name,
 * Mcp-Session-Id, and whatever a later revision adds under the prefix), and
 * nothing else. The client's own credentials and cookies are for billing, not
 * for the operator's server, so they never pass.
 */
export function mcpRequestHeaders(
  headers: Record<string, string | string[] | undefined>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers ?? {})) {
    if (!/^mcp-[a-z0-9-]+$/i.test(key)) continue;
    const v = Array.isArray(value) ? value.join(', ') : value;
    if (typeof v === 'string' && !/[\r\n]/.test(v)) out[key.toLowerCase()] = v;
  }
  return out;
}

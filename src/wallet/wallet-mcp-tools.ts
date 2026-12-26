import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { WALLET_WIDGET_HTML, WALLET_WIDGET_URI, WIDGET_MIME } from './wallet-widget';

/** What the two wallet MCP servers (wallet-mcp-*-server.ts) register their tools with. */

export const purchaseKey = z
  .string()
  .max(128)
  .describe(
    'One operationKey per purchase, 16 to 128 visible ASCII characters. Reuse it for the same request after a timeout.',
  );

/**
 * registerTool with all four hints filled (app directories flag tools without
 * them; read-only tools touch nothing outside the wallet), cast at the
 * boundary: registerTool's inference over literal zod schemas recurses too deep.
 */
export function annotated(server: McpServer) {
  const bound = server.registerTool.bind(server) as (
    name: string,
    config: Record<string, unknown>,
    cb: (args: Record<string, any>) => Promise<unknown>,
  ) => unknown;
  return (
    name: string,
    config: Record<string, unknown>,
    cb: (args: Record<string, any>) => Promise<unknown>,
  ) => {
    const a = (config.annotations ?? {}) as Record<string, boolean | undefined>;
    const readOnly = a.readOnlyHint ?? false;
    return bound(
      name,
      {
        ...config,
        annotations: {
          ...a,
          title: config.title,
          readOnlyHint: readOnly,
          destructiveHint: a.destructiveHint ?? false,
          idempotentHint: a.idempotentHint ?? readOnly,
          openWorldHint: a.openWorldHint ?? !readOnly,
        },
      },
      cb,
    );
  };
}

export async function cardResult(fn: () => Promise<Record<string, unknown>>) {
  try {
    const data = await fn();
    const { qrSvg: _qr, ...rest } = data;
    // Text for clients without UI (no SVG in it); the card reads structuredContent.
    return { ...text(rest), structuredContent: data };
  } catch (error: any) {
    return {
      ...text({ message: error?.response?.message ?? error?.message ?? 'Failed' }),
      isError: true,
    };
  }
}

/** The wallet card (MCP Apps / ChatGPT Apps SDK), served as a ui:// resource. */
export function registerWidget(server: McpServer) {
  (server.registerResource.bind(server) as any)(
    'wallet-card',
    WALLET_WIDGET_URI,
    { title: 'INITE wallet', mimeType: WIDGET_MIME },
    async () => ({
      contents: [
        {
          uri: WALLET_WIDGET_URI,
          mimeType: WIDGET_MIME,
          text: WALLET_WIDGET_HTML,
          _meta: {
            ui: { prefersBorder: true },
            'openai/widgetPrefersBorder': true,
            'openai/widgetDescription':
              'The INITE wallet: balance, address to top up, recent payments.',
          },
        },
      ],
    }),
  );
}

export function text(value: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }] };
}

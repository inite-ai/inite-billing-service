import { CLIENT_CAPABILITIES, MCP_VERSION, PAID_CALLS, PROTOCOL_VERSION } from './paid-calls';

const sentinel = /^=\?base64\?(.*)\?=$/;

export function mcpNameHeader(name: string): string {
  if (/^[\x20-\x7e]+$/.test(name) && name === name.trim() && !sentinel.test(name)) return name;
  return '=?base64?' + Buffer.from(name).toString('base64') + '?=';
}

function matchesName(header: string | undefined, name: string): boolean {
  if (!header) return false;
  const encoded = sentinel.exec(header);
  return encoded ? encoded[1] === Buffer.from(name).toString('base64') : header === name;
}

// Validate before an HTTP request can obtain a quote, reserve or settle.
// A request with no paid-calls declaration remains on the ordinary proxy path.
export function paidEnvelopeError(message: any, headers: Record<string, string>) {
  const meta = message?.params?._meta;
  const version = meta?.[PROTOCOL_VERSION];
  const methods = meta?.[CLIENT_CAPABILITIES]?.extensions;
  const paying = meta?.[PAID_CALLS] || meta?.['x402/payment'];
  if (!methods?.[PAID_CALLS] && !paying) return;
  if (!version && headers['mcp-protocol-version'] !== MCP_VERSION) return;
  if (!version || !meta?.[CLIENT_CAPABILITIES]) return { code: -32602, message: 'Invalid params' };
  if (version !== MCP_VERSION)
    return {
      code: -32022,
      message: 'Unsupported protocol version',
      data: { requested: version, supported: [MCP_VERSION] },
    };
  if (!methods?.[PAID_CALLS])
    return {
      code: -32021,
      message: 'Missing required client capability',
      data: { requiredCapabilities: { extensions: { [PAID_CALLS]: {} } } },
    };
  if (
    headers['mcp-protocol-version'] !== version ||
    headers['mcp-method'] !== message.method ||
    (message.method === 'tools/call' &&
      (typeof message.params.name !== 'string' ||
        !matchesName(headers['mcp-name'], message.params.name)))
  ) {
    return { code: -32020, message: 'Header mismatch' };
  }
}

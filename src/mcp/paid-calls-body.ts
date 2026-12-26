/**
 * The JSON-RPC message inside an upstream's answer: finding it (one JSON
 * message or an SSE stream), putting a changed one back, the two shapes the
 * gateway answers with in place of the upstream (an error, a tool result
 * marked `isError`), and what the gateway reads out of an answer before it
 * charges for it.
 */
import { CREDIT_UNIT, PAID_CALLS, record } from './paid-calls-protocol';

export function error(
  id: unknown,
  code: number,
  message: string,
  data: Record<string, unknown>,
): string {
  return JSON.stringify({ jsonrpc: '2.0', id: id ?? null, error: { code, message, data } });
}

export function toolRefusal(
  id: unknown,
  content: Record<string, unknown>,
  meta: Record<string, unknown>,
): string {
  return JSON.stringify({
    jsonrpc: '2.0',
    id: id ?? null,
    result: {
      resultType: 'complete',
      isError: true,
      structuredContent: content,
      content: [{ type: 'text', text: JSON.stringify(content) }],
      _meta: meta,
    },
  });
}

/**
 * The JSON-RPC response in an upstream's answer, and how to put a changed one
 * back. The answer is either one JSON message or an SSE stream (the gateway
 * asks for both, as MCP's HTTP transport has it) in which one event carries
 * the response; the stream's other events are left as they came.
 */
export function locate(body: string): { message: any; put: (message: any) => string } | null {
  try {
    const message = JSON.parse(body);
    if (record(message)) return { message, put: (m) => JSON.stringify(m) };
    return null;
  } catch {
    // Not one JSON message: read it as a stream of events.
  }
  const events = body.split(/\r?\n\r?\n/);
  for (let i = events.length - 1; i >= 0; i--) {
    const lines = events[i].split(/\r?\n/);
    const data = lines
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).replace(/^ /, ''))
      .join('\n');
    if (!data) continue;
    let message: any;
    try {
      message = JSON.parse(data);
    } catch {
      continue;
    }
    const m = record(message);
    if (!m || !('result' in m || 'error' in m)) continue;
    return {
      message,
      put: (changed) => {
        const kept = lines.filter((l) => !l.startsWith('data:'));
        const copy = [...events];
        copy[i] = [...kept, `data: ${JSON.stringify(changed)}`].join('\n');
        return copy.join('\n\n');
      },
    };
  }
  return null;
}

/**
 * Rewrite the JSON-RPC result of the upstream's answer, or leave the answer
 * as it came: a batch, an error or bytes that are neither JSON nor an event
 * stream are returned untouched.
 */
export function withResult(body: string, change: (result: Record<string, any>) => void): string {
  const found = locate(body);
  const result = record(found?.message?.result);
  if (!found || !result) return body;
  change(result);
  return found.put(found.message);
}

/**
 * What a call used, as the operator's server says in its own result:
 * `_meta["ai.inite/paid-calls"].usage`, whole credits. Read only for a server
 * whose prices are ceilings. The answer can lower the charge and never raise
 * it: anything missing, malformed or above the price is the price.
 */
export function usedCredits(body: string, price: number): number {
  const result = record(locate(body)?.message?.result);
  const u = record(record(record(result?._meta)?.[PAID_CALLS])?.usage);
  if (!u || u.unit !== CREDIT_UNIT || typeof u.amount !== 'string') return price;
  if (!/^\d{1,9}$/.test(u.amount)) return price;
  return Math.min(parseInt(u.amount, 10), price);
}

/** A 200 that carries a JSON-RPC error is a call that did not happen: it is not charged. */
export function isJsonRpcError(body: string): boolean {
  return Boolean(record(locate(body)?.message)?.error);
}

/**
 * Did the upstream answer the call at all? A paid call is charged for an
 * answer the gateway can read: bytes it cannot find a JSON-RPC response in
 * are an upstream failure, not a result somebody owes for.
 */
export function hasResult(body: string): boolean {
  const result = record(locate(body)?.message?.result);
  // An intermediate exchange is not delivery. In particular an upstream
  // elicitation must release the hold before the client supplies more input.
  return !!result && (result.resultType === undefined || result.resultType === 'complete');
}

/**
 * The request billing makes to a seller for an agent, at its edges: which of
 * the agent's headers are not passed on, and how the seller's answer is shown
 * to the agent.
 */

/** Headers an agent may not set on the request billing makes for it. */
export const BLOCKED_HEADERS =
  /^(host|cookie|authorization|proxy-|x-payment|payment-|content-length)/i;

/** The seller's answer as the agent sees it. */
export function answer(response: {
  status: number;
  headers: Record<string, string>;
  body: string;
  truncated?: boolean;
}) {
  return {
    status: response.status,
    contentType: response.headers['content-type'] ?? null,
    body: response.body,
    ...(response.truncated ? { truncated: true } : {}),
  };
}

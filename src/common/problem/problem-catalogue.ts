/**
 * The closed list of problem codes this API answers with (RFC 9457).
 *
 * WHY. Errors left the service in the shape Nest gives them,
 * `{ statusCode, message, error }`, as plain JSON: a caller had the status
 * and a sentence to go on, and the few refusals that carried a word of their
 * own (`access_policy_denied`, `INSUFFICIENT_CREDITS`, a commitment's `code`)
 * each put it in a different member. A problem names the kind of failure in
 * one place, `code`, and `type` is the address of the page that says what it
 * means.
 *
 * Two kinds of entry:
 *  - one per HTTP status, used when the refusal says nothing more specific;
 *  - the words refusals already carried, spelled exactly as they were
 *    (callers branch on them), so `code` equals the old member.
 *
 * `status` here is the status the code usually comes with. The document's own
 * `status` is always the status of the response it is in.
 *
 * The page: docs/problems.md, rendered at /docs/problems.
 */
export const PROBLEM_BASE = 'https://billing.inite.ai/docs/problems#';

export const PROBLEM_CONTENT_TYPE = 'application/problem+json';

export interface ProblemType {
  status: number;
  title: string;
  /** What it means and what to do. For a 5xx this is also the `detail` sent. */
  what: string;
}

const BY_STATUS = {
  bad_request: {
    status: 400,
    title: 'Bad request',
    what: 'A parameter or the body is missing or malformed. Read detail, fix the request and send it again.',
  },
  unauthorized: {
    status: 401,
    title: 'Unauthorized',
    what: 'No credential, or one that is not accepted: send a valid INITE Auth token or a service key.',
  },
  payment_required: {
    status: 402,
    title: 'Payment required',
    what: 'The account cannot pay for this. The detail says what is missing.',
  },
  forbidden: {
    status: 403,
    title: 'Forbidden',
    what: 'The credential is valid, but it may not do this.',
  },
  not_found: {
    status: 404,
    title: 'Not found',
    what: 'Nothing has this id or path, or it is not yours to see.',
  },
  method_not_allowed: {
    status: 405,
    title: 'Method not allowed',
    what: 'This address takes another HTTP method.',
  },
  not_acceptable: {
    status: 406,
    title: 'Not acceptable',
    what: 'The response cannot be given in a form the Accept header allows.',
  },
  request_timeout: {
    status: 408,
    title: 'Request timeout',
    what: 'The request took too long to arrive. Send it again.',
  },
  conflict: {
    status: 409,
    title: 'Conflict',
    what: 'The thing is in a state that does not allow this now. Read its current state before trying again.',
  },
  gone: {
    status: 410,
    title: 'Gone',
    what: 'It existed and was removed. Do not retry.',
  },
  payload_too_large: {
    status: 413,
    title: 'Payload too large',
    what: 'The body is over the limit. Send less.',
  },
  unsupported_media_type: {
    status: 415,
    title: 'Unsupported media type',
    what: 'Send the body as Content-Type: application/json.',
  },
  unprocessable: {
    status: 422,
    title: 'Unprocessable',
    what: 'The request is well formed but cannot be carried out as asked. The detail says why.',
  },
  rate_limited: {
    status: 429,
    title: 'Too many requests',
    what: 'Slow down and try again in a minute.',
  },
  client_error: {
    status: 400,
    title: 'Request refused',
    what: 'The request was refused with a 4xx status that has no code of its own. The status and detail say why.',
  },
  internal_error: {
    status: 500,
    title: 'Internal error',
    what: 'The service failed to handle the request. Nothing on your side needs to change; try again later and quote instance when reporting it.',
  },
  not_implemented: {
    status: 501,
    title: 'Not implemented',
    what: 'This is not available on this installation.',
  },
  bad_gateway: {
    status: 502,
    title: 'Bad gateway',
    what: 'A service this one depends on answered badly. Try again later.',
  },
  unavailable: {
    status: 503,
    title: 'Unavailable',
    what: 'This is not available right now. Try again later.',
  },
  timeout: {
    status: 504,
    title: 'Timed out',
    what: 'A service this one depends on took too long. Try again later.',
  },
} as const satisfies Record<string, ProblemType>;

const SPECIFIC = {
  validation_failed: {
    status: 400,
    title: 'Validation failed',
    what: 'One or more fields of the body or query are missing, unknown or malformed. errors lists the fields, each with a sentence in its detail.',
  },
  // src/access: the declared access policy, `enforce` mode. The old member is `error`.
  access_policy_denied: {
    status: 403,
    title: 'Credential not accepted on this route',
    what: 'The route is not for this kind of credential (for example a token an application holds, on a route for a signed-in person). reason says which rule refused it.',
  },
  access_policy_unavailable: {
    status: 503,
    title: 'Access could not be checked',
    what: 'Access to this route could not be checked; try again.',
  },
  // src/auth/demo-session.ts. The old member is `error`.
  demo_read_only: {
    status: 403,
    title: 'Demo session is read-only',
    what: 'A demo session can look but not change anything. Sign in with an account of your own.',
  },
  // src/assistant/assistant-budget.service.ts.
  assistant_budget_exceeded: {
    status: 429,
    title: 'Assistant limit reached',
    what: 'The requests or model tokens this account may use on the assistant chat in the hour or the day are used up. limit says which; wait the seconds in Retry-After (also in retry_after) before asking again.',
  },
  assistant_budget_unavailable: {
    status: 503,
    title: 'Assistant not available',
    what: 'The use of a demo session could not be counted, so the assistant did not answer. Try again after the seconds in Retry-After.',
  },
  // src/credits/credit-holds.service.ts (HOLD_ERRORS). The old member is `code`.
  INSUFFICIENT_CREDITS: {
    status: 402,
    title: 'Insufficient credits',
    what: 'The balance does not cover the hold. required and available say by how much.',
  },
  QUOTA_EXCEEDED: {
    status: 403,
    title: 'Quota exceeded',
    what: 'The plan’s quota for this feature is used up for the period. quota says which.',
  },
  HOLD_NOT_FOUND: {
    status: 404,
    title: 'Hold not found',
    what: 'This service has no hold with this id.',
  },
  HOLD_RELEASED: {
    status: 409,
    title: 'Hold released',
    what: 'The hold was released and its credits went back. Take a new hold.',
  },
  HOLD_EXPIRED: {
    status: 409,
    title: 'Hold expired',
    what: 'The hold expired and its credits went back. Take a new hold.',
  },
  HOLD_SETTLED: {
    status: 409,
    title: 'Hold settled',
    what: 'The hold was already settled into a charge; a charge is not released.',
  },
  HOLD_IN_PROGRESS: {
    status: 409,
    title: 'Hold in progress',
    what: 'Another call with the same key is still running. Repeat the call shortly.',
  },
  // src/credits/ledger/admin.ts: an operator's correction of a balance.
  adjust_exceeds_balance: {
    status: 409,
    title: 'Adjustment exceeds balance',
    what: 'The balance does not cover the debit. balance is what it holds and requested the adjustment asked for; nothing was written.',
  },
  // src/commitments (CommitmentError). The old member is `code`.
  cap_exceeded: {
    status: 409,
    title: 'Cap exceeded',
    what: 'The stake would take the person over what they may have at stake at a time.',
  },
  invalid_state: {
    status: 409,
    title: 'Invalid state',
    what: 'The commitment is not in a state that allows this; detail names the state.',
  },
  too_early: {
    status: 409,
    title: 'Too early',
    what: 'The promise has not ended yet; a stake is forfeited only after it does.',
  },
  cancel_window_closed: {
    status: 409,
    title: 'Cancel window closed',
    what: 'The time in which the commitment could be cancelled has passed.',
  },
  cancel_limit: {
    status: 409,
    title: 'Cancel limit reached',
    what: 'Too many stakes were cancelled in the last 30 days.',
  },
  idempotency_key_reused: {
    status: 409,
    title: 'Idempotency key reused',
    what: 'This idempotency key was already used for a different request: another transition of the commitment, or a charge or hold on other terms. Use a new key.',
  },
  operation_conflict: {
    status: 409,
    title: 'Operation key belongs to another payment',
    what: 'This operationKey was already used in this wallet for a payment on other terms (another amount, payee, asset or request). Nothing was signed. Check the outcome of that payment; a different purchase needs a new key.',
  },
  invalid_tier: {
    status: 400,
    title: 'Invalid tier',
    what: 'The product is not a stake offer, or has no such tier.',
  },
  invalid_ends_at: {
    status: 400,
    title: 'Invalid end time',
    what: 'The promise must end within the shortest and longest time the offer allows.',
  },
  unknown_charity: {
    status: 400,
    title: 'Unknown charity',
    what: 'The offer does not list this charity.',
  },
  price_out_of_sync: {
    status: 400,
    title: 'Price out of sync',
    what: 'The stake prices in the catalogue do not match the offer; an operator has to sync them.',
  },
  verification_required: {
    status: 400,
    title: 'Verification required',
    what: 'A stake of this size needs a referee or proof.',
  },
} as const satisfies Record<string, ProblemType>;

export const PROBLEM_TYPES = { ...BY_STATUS, ...SPECIFIC } as const;

export type ProblemCode = keyof typeof PROBLEM_TYPES;

const STATUS_CODES = new Map<number, ProblemCode>(
  (Object.entries(BY_STATUS) as [ProblemCode, ProblemType][])
    .filter(([code]) => code !== 'client_error')
    .map(([code, t]) => [t.status, code]),
);

export function isProblemCode(value: unknown): value is ProblemCode {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(PROBLEM_TYPES, value);
}

/** The code for a status with nothing more specific to say: never outside the list. */
export function problemCodeFor(status: number): ProblemCode {
  return STATUS_CODES.get(status) ?? (status >= 500 ? 'internal_error' : 'client_error');
}

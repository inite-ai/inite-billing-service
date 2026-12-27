# Errors: problem details

> The rendered version lives at [billing.inite.ai/docs/problems](https://billing.inite.ai/docs/problems).

Every error of the REST API is an [RFC 9457](https://www.rfc-editor.org/rfc/rfc9457) problem
document, sent as `application/problem+json`:

```json
{
  "type": "https://billing.inite.ai/docs/problems#not_found",
  "title": "Not found",
  "status": 404,
  "detail": "Price not found",
  "instance": "urn:uuid:3f2b8c1e-7a44-4d0b-9a57-0c1f6f0c2a11",
  "code": "not_found",
  "statusCode": 404,
  "message": "Price not found",
  "error": "Not Found"
}
```

| Member | What it is |
|---|---|
| `type` | The address of this page, at the entry for `code`. |
| `title` | The kind of failure, the same for every response with this `code`. |
| `status` | The HTTP status of the response, a number. |
| `detail` | What went wrong with this request. For a 5xx it is a general sentence and never says what failed inside. |
| `instance` | `urn:uuid:<request id>`. The same id is in the `X-Request-Id` response header and in the service's log line for a 5xx. A caller's own `X-Request-Id` is used when it is a UUID. |
| `code` | One of the codes below. Branch on this, not on `detail`. |
| `errors` | Only with `validation_failed`: `[{ "field": "items.0.price", "detail": "price must be a positive number" }]`, the fields that failed, each by name with a sentence saying why. Never what was sent in them. |

## The members that were there before

`statusCode`, `message` and `error` are what the API answered with before it answered with
problem documents. They are deprecated: read `status`, `detail` and `code` instead (`errors` for
the fields of a failed validation). Whether they are still sent is the runtime setting
`PROBLEM_LEGACY_MEMBERS`, changed by an operator on `/admin/access`:

| `PROBLEM_LEGACY_MEMBERS` | An error body |
|---|---|
| `on` (default) | Carries `statusCode`, `message` and `error` beside the problem's members, as described below. |
| `off` | Leaves those three out. Everything else is the same: the status, the content type, the problem's members, and what a refusal carried besides (`reason`, `required`, `available`, `quota`). |

| Was | Read instead |
|---|---|
| `statusCode` | `status` (or the HTTP status of the response) |
| `message` | `detail`; for a failed validation, `errors[].detail` has the sentence for each field that `message` listed. |
| `error` | `code` (`access_policy_denied`, `access_policy_unavailable`, `demo_read_only` are the same words); `title` for the status text |

The paths under [What is not a problem document](#what-is-not-a-problem-document) are the same
in both modes.

While the setting is `on`, nothing was removed. `statusCode`, `message` and `error` are in every response that had them, with
the same values, and so is everything a refusal carried besides: `reason` with
`access_policy_denied`, `required` and `available` with `INSUFFICIENT_CREDITS`, `quota` with
`QUOTA_EXCEEDED`. A client that reads those keeps working unchanged. What a client has to
tolerate is the content type, `application/problem+json` where it was `application/json`; the
body parses as JSON as before.

One member changed its value. The 409 of `POST /v1/assistant/actions/:id/confirm` and `/reject`
carried the action's state as a string in `status`. `status` is now the HTTP status, as in every
problem document, and the action's state is in `actionStatus`.

A refusal that already had a `code` (credit holds, commitments) keeps it as the `code`. A refusal
whose word was in `error` (`access_policy_denied`, `access_policy_unavailable`, `demo_read_only`)
has the same word in `code`, and `error` is unchanged.

## Codes by status

Used when the refusal has nothing more specific to say. A 4xx status without a row of its own is
`client_error`; a 5xx without one is `internal_error`.

| `code` | Usual status | Title | What it means, what to do |
|---|---|---|---|
| `bad_request` | 400 | Bad request | A parameter or the body is missing or malformed. Read detail, fix the request and send it again. |
| `unauthorized` | 401 | Unauthorized | No credential, or one that is not accepted: send a valid INITE Auth token or a service key. |
| `payment_required` | 402 | Payment required | The account cannot pay for this. The detail says what is missing. |
| `forbidden` | 403 | Forbidden | The credential is valid, but it may not do this. |
| `not_found` | 404 | Not found | Nothing has this id or path, or it is not yours to see. |
| `method_not_allowed` | 405 | Method not allowed | This address takes another HTTP method. |
| `not_acceptable` | 406 | Not acceptable | The response cannot be given in a form the Accept header allows. |
| `request_timeout` | 408 | Request timeout | The request took too long to arrive. Send it again. |
| `conflict` | 409 | Conflict | The thing is in a state that does not allow this now. Read its current state before trying again. |
| `gone` | 410 | Gone | It existed and was removed. Do not retry. |
| `payload_too_large` | 413 | Payload too large | The body is over the limit. Send less. |
| `unsupported_media_type` | 415 | Unsupported media type | Send the body as Content-Type: application/json. |
| `unprocessable` | 422 | Unprocessable | The request is well formed but cannot be carried out as asked. The detail says why. |
| `rate_limited` | 429 | Too many requests | Slow down and try again in a minute. |
| `client_error` | 400 | Request refused | The request was refused with a 4xx status that has no code of its own. The status and detail say why. |
| `internal_error` | 500 | Internal error | The service failed to handle the request. Nothing on your side needs to change; try again later and quote instance when reporting it. |
| `not_implemented` | 501 | Not implemented | This is not available on this installation. |
| `bad_gateway` | 502 | Bad gateway | A service this one depends on answered badly. Try again later. |
| `unavailable` | 503 | Unavailable | This is not available right now. Try again later. |
| `timeout` | 504 | Timed out | A service this one depends on took too long. Try again later. |

## Codes of their own

The status in the table is the usual one; `status` in the response is always the response's own
(a commitment's `not_found` comes with 400).

### Validation

| `code` | Usual status | Title | What it means, what to do |
|---|---|---|---|
| `validation_failed` | 400 | Validation failed | One or more fields of the body or query are missing, unknown or malformed. errors lists the fields, each with a sentence in its detail. |

### Access policy and demo sessions

| `code` | Usual status | Title | What it means, what to do |
|---|---|---|---|
| `access_policy_denied` | 403 | Credential not accepted on this route | The route is not for this kind of credential (for example a token an application holds, on a route for a signed-in person). reason says which rule refused it. |
| `access_policy_unavailable` | 503 | Access could not be checked | Access to this route could not be checked; try again. |
| `demo_read_only` | 403 | Demo session is read-only | A demo session can look but not change anything. Sign in with an account of your own. |

### Assistant chat (`/v1/assistant/chat`)

A refusal comes before the stream begins, with a `Retry-After` header; `retry_after` in the body
is the same number of seconds. `limit` is one of `requests_per_hour`, `requests_per_day`,
`tokens_per_day`, `address_requests_per_hour` (the last for demo sessions only).

| `code` | Usual status | Title | What it means, what to do |
|---|---|---|---|
| `assistant_budget_exceeded` | 429 | Assistant limit reached | The requests or model tokens this account may use on the assistant chat in the hour or the day are used up. limit says which; wait the seconds in Retry-After (also in retry_after) before asking again. |
| `assistant_budget_unavailable` | 503 | Assistant not available | The use of a demo session could not be counted, so the assistant did not answer. Try again after the seconds in Retry-After. |

### Credit holds (`/v1/credits/holds`)

| `code` | Usual status | Title | What it means, what to do |
|---|---|---|---|
| `INSUFFICIENT_CREDITS` | 402 | Insufficient credits | The balance does not cover the hold. required and available say by how much. |
| `QUOTA_EXCEEDED` | 403 | Quota exceeded | The plan’s quota for this feature is used up for the period. quota says which. |
| `HOLD_NOT_FOUND` | 404 | Hold not found | This service has no hold with this id. |
| `HOLD_RELEASED` | 409 | Hold released | The hold was released and its credits went back. Take a new hold. |
| `HOLD_EXPIRED` | 409 | Hold expired | The hold expired and its credits went back. Take a new hold. |
| `HOLD_SETTLED` | 409 | Hold settled | The hold was already settled into a charge; a charge is not released. |
| `HOLD_IN_PROGRESS` | 409 | Hold in progress | Another call with the same key is still running. Repeat the call shortly. |

### Credit adjustments (`/v1/credits/adjust`, `/v1/admin/credits/adjust`)

| `code` | Usual status | Title | What it means, what to do |
|---|---|---|---|
| `adjust_exceeds_balance` | 409 | Adjustment exceeds balance | The balance does not cover the debit. balance is what it holds and requested the adjustment asked for; nothing was written. |

### Commitments (`/v1/commitments`)

| `code` | Usual status | Title | What it means, what to do |
|---|---|---|---|
| `cap_exceeded` | 409 | Cap exceeded | The stake would take the person over what they may have at stake at a time. |
| `invalid_state` | 409 | Invalid state | The commitment is not in a state that allows this; detail names the state. |
| `too_early` | 409 | Too early | The promise has not ended yet; a stake is forfeited only after it does. |
| `cancel_window_closed` | 409 | Cancel window closed | The time in which the commitment could be cancelled has passed. |
| `cancel_limit` | 409 | Cancel limit reached | Too many stakes were cancelled in the last 30 days. |
| `idempotency_key_reused` | 409 | Idempotency key reused | This idempotency key was already used for a different request: another transition of the commitment, or a charge or hold on other terms. Use a new key. |
| `operation_conflict` | 409 | Operation key belongs to another payment | This `operationKey` was already used in this wallet for a payment on other terms (another amount, payee, asset or request). Nothing was signed. Check the outcome of that payment; a different purchase needs a new key. |
| `invalid_tier` | 400 | Invalid tier | The product is not a stake offer, or has no such tier. |
| `invalid_ends_at` | 400 | Invalid end time | The promise must end within the shortest and longest time the offer allows. |
| `unknown_charity` | 400 | Unknown charity | The offer does not list this charity. |
| `price_out_of_sync` | 400 | Price out of sync | The stake prices in the catalogue do not match the offer; an operator has to sync them. |
| `verification_required` | 400 | Verification required | A stake of this size needs a referee or proof. |

## What is not a problem document

These answer as they did before, because their shape belongs to another protocol or to the party
calling:

| Path | Why |
|---|---|
| `/mcp`, `/mcp/wallet`, `/mcp/s/:slug` | MCP: errors are JSON-RPC's and the transport's; the 401 and scope 403 carry the RFC 6750 `WWW-Authenticate` challenge with their old body. |
| `/.well-known/oauth-protected-resource/...`, `/mcp/s/:slug/did.json` | RFC 9728 metadata and DID documents. |
| `/webhooks/:rail`, `/v1/notifications/webhooks/resend` | Payment and mail providers call these and act on the status. |
| `/v1/x402/sessions/:id` | x402: the 402, its `PAYMENT-REQUIRED` header and its body are the protocol's. |

A response that is an outcome and not an error is also unchanged: the 409 `needs_approval` of a
wallet payment (`status`, `reason`, `approveUrl`), the 503 report of `GET /health/ready`, and
`POST /v1/credits/consume` answering `200 { success: false }`.

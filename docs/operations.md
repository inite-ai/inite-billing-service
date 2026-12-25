# Operations

> The rendered version (with diagrams) lives at
> [billing.inite.ai/docs/operations](https://billing.inite.ai/docs/operations).

Deploying, flipping feature flags safely, and extending the service.

## Deploy pipeline

- **Branch flow**: `main` is PR-only (branch protection; `build-test` is a
  required check, admins included). Squash-merge titles follow Conventional
  Commits — release-please parses them.
- **On merge to main**: `.github/workflows/deploy.yml` runs CI, then deploys
  backend/frontend to `billing.inite.ai` (path-filtered — only what changed).
- **Releases**: release-please maintains a release PR; merging it tags
  `vX.Y.Z`, updates `CHANGELOG.md`, and builds the immutable Docker image
  (`:vX.Y.Z`, `:X.Y`) via `release-image.yml` — releases do **not** tag `:latest`
  (that tracks the rolling `main` deploy only)
  (needs `DOCKERHUB_USERNAME` / `DOCKERHUB_TOKEN` secrets).
- **CI safety net**: lint, build, full jest suite against pgvector
  postgres + redis services, frontend typecheck+build, docker build, npm
  audit, CodeQL, gitleaks (full history), dependency review, scorecard.

```mermaid
flowchart LR
  pr["PR → main<br/>squash · Conventional Commits"] --> ci["CI<br/>lint · jest · build<br/>CodeQL · gitleaks · audit"]
  ci --> deploy["deploy.yml<br/>(path-filtered)"]
  deploy --> be["backend<br/>migrate deploy → restart"]
  deploy --> fe["frontend<br/>Docker :latest → recreate"]
  be --> live["billing.inite.ai"]
  fe --> live
  rp["release-please PR"] -->|merge| tag["tag vX.Y.Z<br/>immutable :vX.Y.Z image"]
```

## Database

- Postgres must support the `vector` extension (`pgvector/pgvector` image, or
  RDS/Cloud SQL/Neon which ship it). **Verify before deploying the embeddings
  migration** — `prisma migrate deploy` runs `CREATE EXTENSION vector`. Local
  compose / CI use `pgvector/pgvector:pg15`; the shared production Postgres runs
  `pgvector/pgvector:pg14`.
- Migrations are append-only and applied automatically on boot
  (`prisma migrate deploy`).
- Backups: the `billing` schema is the money ledger — treat it accordingly.

## Feature flags & rollout order

Everything new ships **dark**. Recommended enable order:

| Step | Flag(s) | Prerequisites | Verify |
|---|---|---|---|
| 1. Assistant | `ANTHROPIC_API_KEY` (+`ANTHROPIC_MODEL`) | — | chat streams in dashboard; `assistant_tool_calls` rows appear |
| 2. Email | `NOTIFICATIONS_EMAIL_ENABLED=true`, `RESEND_API_KEY`, `EMAIL_FROM` | Resend account, domain verified (SPF+DKIM), `RESEND_WEBHOOK_SECRET` + webhook `POST /v1/notifications/webhooks/resend` | `POST /v1/admin/outreach/test-email` lands in an inbox; delivery status flips to `delivered` |
| 3. Outreach | `OUTREACH_ENABLED=true`, `OUTREACH_TRIGGERS=abandoned_checkout` | step 2 | `/admin/outreach` shows sends; then add `dunning,winback,trial_ending` |
| 4. Embeddings | `EMBEDDINGS_ENABLED=true`, `OPENAI_API_KEY` | pgvector live | `GET /v1/products/search?q=` returns scored results |
| 5. Risk blocking | `RISK_BLOCKING_ENABLED=true` | weeks of monitor-only data; check false-positive rate in `/admin/risk/stats` | flagged checkouts blocked |
| optional | `RECS_LLM_EXPLAIN=true` | — | offer cards show one-line explanations |

Kill switches work instantly — flipping a flag off stops the surface without
redeploys (env change + restart).

## Old error members (`PROBLEM_LEGACY_MEMBERS`)

Errors are RFC 9457 problem documents ([problems.md](problems.md)). Whether they still carry
`statusCode`, `message` and `error`, the members they had before, is a runtime setting, changed
on `/admin/access` (or `PUT /v1/admin/problems/settings`, operator only), not an environment
variable:

| `PROBLEM_LEGACY_MEMBERS` | Effect |
|---|---|
| `on` (default) | Error bodies carry the three members beside the problem's. |
| `off` | The three are left out. Nothing else about an error changes. MCP, the OAuth metadata, provider webhooks and x402 are the same in both modes. |

- Turn it `off` only after every service that calls this one reads `detail`, `code` and `status`.
  The service does not look into requests to find out who still reads the old members; that is
  established by reading the callers' code.
- To undo, set it back to `on`: no deploy. Each process keeps the setting and re-reads it in the
  background every 15 s, so a change reaches every instance within that time (at once on the
  instance that took the change).
- The setting is kept in Redis. An error never waits for Redis; if it cannot be read, the last
  value read stays in force, and a process that has never read it answers with the members on.
  Without `REDIS_URL` the setting lives in the one process and is `on` again after a restart.
- A change is logged: `PROBLEM_LEGACY_MEMBERS set: off`.

## Assistant chat budget

`POST /v1/assistant/chat` calls the model at the service's expense, so each signed-in person has
a budget for it, counted in Redis by the token's subject (not by network address, and the same
on every instance). The limits are a runtime setting, changed on `/admin/access` (or
`PUT /v1/admin/assistant/budget`, operator only), not environment variables:

| Limit | Default | Counts |
|---|---|---|
| `requestsPerHour` | 30 | Chat requests of one person in a clock hour. |
| `requestsPerDay` | 200 | The same in a day (UTC). |
| `tokensPerDay` | 300000 | Model tokens (input and output) of one person's turns in a day (UTC). |
| `demoRequestsPerHour` | 10 | Requests of one demo persona, which every visitor shares, in an hour. |
| `demoRequestsPerDay` | 50 | The same in a day. |
| `demoTokensPerDay` | 50000 | Model tokens of one demo persona in a day. |
| `demoAddressRequestsPerHour` | 5 | Requests one network address makes through demo sessions in an hour. |

- A request over a limit is answered `429` with the problem `assistant_budget_exceeded`
  ([problems.md](problems.md)) and a `Retry-After` header, before the stream begins. `0` refuses
  every request the limit applies to.
- The windows are fixed: the hour and the day begin on the clock, not at the first request. A
  turn's tokens are known when it ends, so the turn that crosses `tokensPerDay` completes and
  the next one is refused.
- A change reaches every instance within 15 s, without a deploy, and is logged
  (`assistant budget set: ...`).
- If Redis does not answer: a demo session is refused (`503 assistant_budget_unavailable`); any
  other person's request goes through uncounted, with a warning in the log
  (`assistant budget store unavailable, request not counted`). Without `REDIS_URL` the limits
  and the counters live in the one process and start again after a restart.
- The throttler's limit on the route (10 requests a minute per network address, per instance)
  still applies on top.
- A demo session cannot post to the chat today (`demo_read_only`); the demo limits apply from
  the day that route is opened to it.

## Access policy mode

Every route says who it is for with `@Access(...)` (`src/common/access-policy.ts`).
One interceptor (`src/access/`) compares each request that passed its guards
with that declaration. What it does with a request the declaration would
refuse is a runtime setting, changed on `/admin/access` (or
`PUT /v1/admin/access/settings`), not an environment variable:

| `ACCESS_POLICY_MODE` | Effect |
|---|---|
| `observe` (default) | The request goes through unchanged. An `access.would_deny` log line and a counter record the route, the declared policy, the kind of caller, the audience, the client id, whether the token carries `act`, and the reason. No subject, e-mail, token or key is written. |
| `enforce` | The request is refused: 403, `error: "access_policy_denied"`. |
| `off` | The declarations are not looked at. |

- One rule does not depend on the mode, because the guards hold it, not the
  comparison: a route for a signed-in person refuses a token issued for one of
  billing's own OAuth resources (the MCP endpoint, a gateway slug, the wallet
  MCP, the agent wallet API) and a token that carries `act`, with the same 403
  `access_policy_denied`. Such a token works on the resource it was issued for.
- The mode can be overridden per route group (the first path segment after
  `/v1`: `checkout`, `subscriptions`, `admin`, ...), so enforcement can be
  switched on one group at a time.
- `GET /v1/admin/access/would-deny?days=7` (operator only) returns the counts
  by route, kind of caller, client and reason. Read it before enforcing a
  group: it is the list of who would be refused.
- The setting and the counters are kept in Redis (counters for 40 days). A
  request never waits for Redis: each process keeps the setting and re-reads
  it in the background every 15 s. If it cannot be read, the last value read
  stays in force; a process that has never read it runs in `observe`. Without
  `REDIS_URL` both live in the one process.
- A failure inside the comparison itself is logged as `access.policy_error`
  (route, step, error class; once a minute per case). In `observe` the request
  continues. In `enforce` it is answered 503 `access_policy_unavailable`,
  except on a route with a public door.
- A policy marked `{ enforced: false }` is a target: the guards on that route
  admit more callers than it names. `test/access-policy.targets.json` lists
  those routes and only shrinks.

## Ops runbook notes

- **Outreach spend**: worst case is bounded by processor concurrency (2) and
  `max_tokens 600`; watch the template-fallback rate on `/admin/outreach` —
  a spike means the Anthropic API is failing and only templates go out.
- **Email reputation**: bounces/complaints auto-suppress the contact
  (`user_contacts.email_suppressed`); the unsubscribe link sets per-category
  preferences. Dunning is treated as transactional.
- **Stuck jobs**: BullMQ queues (`webhooks`, `outbox`, `notifications`,
  `outreach`, `embeddings`, `affiliate-payouts`) retry with exponential
  backoff; failed notification rows keep `lastError`.
- **Assistant abuse**: chat is throttled 10/min per address and each person has an
  hourly and daily budget of requests and tokens ([Assistant chat budget](#assistant-chat-budget));
  the tool loop caps at 5 iterations; admin tools require the `admin` role from the JWT.
- **Provider credentials** live in `payment_providers.config` — rotate via
  the admin UI, not env.
- **A crypto payment cut short**: recording a transfer is several writes
  (the transfer with its invoice, the transfer on the payment, the event the
  processor settles from). If the process stops between them, the next poll
  of the crypto watcher finishes it: it looks for a final, matched transfer
  whose payment is unsettled and has no `…_final` webhook event, and stores
  that event (`CryptoWatcherScheduler.resume`; the poll's `resumed` count and
  a `Resumed N crypto payment(s)` warning in the log). The order is still paid
  only by the webhook processor. Not finished automatically: an invoice with a
  `tx_hash` and no row in `crypto_transfers` for it (possible only for
  payments recorded before the claim and the row became one transaction) —
  that one needs a person: check the transaction on the explorer first.

## Adding a payment rail

1. Implement the `PaymentRailAdapter` interface (`src/adapters/`):

```typescript
export class NewRailAdapter implements PaymentRailAdapter {
  rail(): string { return 'NEW_RAIL'; }
  async createPaymentIntent(input: CreateIntentInput): Promise<CreateIntentResult> { /* ... */ }
  async getIntentStatus(providerIntentId: string): Promise<IntentStatusResult> { /* ... */ }
}
```

2. Decorate it with `@RegisterConnector(RAILS.NEW_RAIL)` (add the rail to
   `src/common/connectors/rail.ts`) and list it in `AdaptersModule` — the
   `ConnectorRegistry` discovers it and the orchestrator registers it on
   module init; there is no hand-kept list in `main.ts`.
3. Add a webhook endpoint in `src/webhooks/` if the provider pushes events —
   store to `webhook_events` and let the BullMQ processor validate and apply.
4. Answer `quote(order, provider)`: whether the rail takes an order, and as
   what (`one_off` or `open_provider_subscription`). Pure, no network. Add the
   rail to `test/rail-contract.spec.ts`, which holds the answer to what
   `createPaymentIntent` does. A rail that declares `provider_managed` must
   implement `readRenewal`. Amounts go through `roundToMinorUnits`.
5. Add provider credentials via the admin UI (`payment_providers`). They are
   read on every answer: `GET /v1/admin/payable-prices` shows the effect at once.

```mermaid
flowchart LR
  a["1 · implement<br/>PaymentRailAdapter"] --> b["2 · @RegisterConnector<br/>+ AdaptersModule"]
  b --> c["3 · webhook endpoint<br/>if the provider pushes events"]
  c --> d["4 · credentials via admin UI<br/>payment_providers.config"]
  d --> e(["orchestrator · subs · credits<br/>need NO changes"])
```

The orchestrator, subscriptions, credits and entitlements need **no changes**
— that's the point of the adapter boundary.

## Registering a service's metered features

A service that meters AI usage (`/v1/credits/consume`, `/v1/credits/holds`) prices it by
`MeteredFeature` rows. They are data, not migrations: a catalogue file in `docs/catalog/` is applied
by hand after the release that carries it is deployed, the same way as the family plans.

```bash
scripts/catalog/apply-metered-features.sh            # dry run: prints the rows, rolls back
scripts/catalog/apply-metered-features.sh --apply    # commit (backs up the rows it may touch first)
CATALOG=docs/catalog/<file>.json scripts/catalog/apply-metered-features.sh
```

The file names the service by `code`; the service must exist (created in the admin UI, Services, or
`POST /v1/admin/services`, which mints its `apiKey`). The script never reads or prints keys. One-off
edits can still be made under `/admin/metering`.

`docs/catalog/education-metering-2026-12.json` registers `edu.tutor.chat` and
`edu.course.generate` (tokens; 0.001 credits/token, haiku 0.00025, sonnet 0.001, opus 0.005 —
placeholders) under inite.education's existing service `education`.

## Affiliate program

Self-service: users create an affiliate account, share `?ref=CODE` links,
earn configurable multi-level commissions on referred payments; payouts are
generated NET-15 monthly by the daily cron and paid via payout providers.
Levels/rates are configured at `/admin/referral-config`.

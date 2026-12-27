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
  Each container is swapped without a gap: see
  [Deploy: a container swap with no gap](#deploy-a-container-swap-with-no-gap).
- **Releases**: release-please maintains a release PR; merging it tags
  `vX.Y.Z`, updates `CHANGELOG.md`, and builds the immutable Docker image
  (`:vX.Y.Z`, `:X.Y`) on Docker Hub via `release-image.yml`
  (needs `DOCKERHUB_USERNAME` / `DOCKERHUB_TOKEN` secrets). Releases do **not**
  tag `:latest`, and since the deploy moved to GHCR nothing does: use a version
  tag.
- **The images production runs** are this repository's packages,
  `ghcr.io/inite-ai/inite-billing-service` and
  `ghcr.io/inite-ai/inite-billing-frontend`, tagged by commit. `deploy.yml`
  pushes and pulls them with the job's own token; no registry secret is read.
- **CI safety net**: lint, build, full jest suite against pgvector
  postgres + redis services, frontend typecheck+build, docker build, npm
  audit, CodeQL, gitleaks (full history), dependency review, scorecard.

```mermaid
flowchart LR
  pr["PR → main<br/>squash · Conventional Commits"] --> ci["CI<br/>lint · jest · build<br/>CodeQL · gitleaks · audit"]
  ci --> deploy["deploy.yml<br/>(path-filtered)"]
  deploy --> be["backend<br/>migrate → swap"]
  deploy --> fe["frontend<br/>swap"]
  be --> live["billing.inite.ai"]
  fe --> live
  rp["release-please PR"] -->|merge| tag["tag vX.Y.Z<br/>immutable :vX.Y.Z image"]
```

## Deploy: a container swap with no gap

The images are built on GitHub-hosted runners; the runner on the host only
pulls them and swaps containers. Postgres and Redis are the host's shared
ones and are not touched.

Until December 2026 a deploy replaced the app containers in place
(`docker-compose up -d --force-recreate`, and `down` + `up -d` when the
workflow itself changed). From the stop of the old container until the new
one had migrated and booted, Traefik had no backend for the router: `/health`
and every API path answered 404 for that time, on every deploy. Now each
container is replaced by `deploy/gapless-swap.sh` (the same script as INITE
Auth's).

### What a deploy does

1. Pulls this commit's image and writes its tag to `.env`
   (`BILLING_API_TAG` / `BILLING_WEB_TAG`). The full deploy (a change to
   `deploy.yml` or `deploy/**`, or `force_all`) also writes the secrets to
   `.env` and copies `deploy/docker-compose.prod.yml` to the host.
2. **Migration, once, before anything changes**: `sh scripts/migrate.sh` in a
   one-off container of the new API image. If it fails, no container is
   started or stopped and the job fails. (The new container runs the same
   script at its own start, as every container of this image does; by then
   there is nothing left to apply.)
3. **New API container beside the old one** (`compose up --no-recreate
   --scale billing-service=2`). It has routers of its own, named
   `…-<SWAP_ID>`, with a higher priority than the old container's.
4. **Wait for its Docker healthcheck** (`/health/ready`: database and Redis).
   Traefik's docker provider leaves a container out while its health is
   `starting` or `unhealthy`, so until this moment every request still goes
   to the old container.
5. **Confirm the switch**: Traefik's access log must show a request served
   through a router of this `SWAP_ID` (the script sends requests to the probe
   URL meanwhile), and the probe URL must answer. The wait is up to 180 s
   because Traefik buffers its access log: on a quiet host a line reaches the
   file only when the buffer fills. The old container serves throughout.
6. If 4 or 5 does not happen in time, the new container is removed. The old
   one never stopped serving. The job fails and `.env` goes back to the
   previous tag.
7. **The name moves**: the old container becomes
   `inite-billing-service-retiring-<SWAP_ID>`, the new one
   `inite-billing-service`.
8. **The old container retires**: by now no router sends it anything. After
   5 s for requests in flight it is stopped (SIGTERM, 30 s to finish: see below),
   the probe runs once more (a failure starts the old container again and
   removes the new one), then it is removed.
9. The same for `billing-frontend` when it changed (no one-off step).

Roll back a release by re-running the deploy workflow of the commit to go
back to, or by reverting the change: either swaps that commit's images in the
same way. No migration is undone.

### Rules this puts on a change

**Two API processes run at once for about a minute on every deploy, and the
old one runs on the new schema from step 2 on.**

- **A migration must be one the previous release can work with.** Add a
  nullable column or a column with a default, a new table, a new index: fine.
  Drop or rename a column or table, add `NOT NULL` without a default, narrow
  a type, change the meaning of stored values: split it over releases (add
  and write both; stop reading the old shape; drop it). Before the swap the
  old container was stopped before the migration ran, so this was not needed.
- **A scheduled job must be safe to run twice.** The `@Cron` jobs run in the
  API process, so for that minute there are two schedulers. Eleven of them
  take the Redis lock of `DistributedLockService` (`lock:cron:<name>`), which
  stops two runs at the same moment but not a second run right after the
  first; all of them, and the ones without the lock, claim what they act on
  (a conditional `UPDATE`, `FOR UPDATE`, an advisory lock, a unique index or
  a fixed BullMQ `jobId`) or only delete expired rows. Keep that property in
  a new job: the lock alone is not enough.
- **Two BullMQ workers on one queue** is BullMQ's ordinary mode; a job goes
  to one of them.
- **Nothing a request needs may live in one process.** The rate limiter's
  counters are per process (so the limit is looser for that minute); the
  checkout idempotency keys are in Redis.
- **Traefik labels** (`deploy/docker-compose.prod.yml`): a router or service
  name ends in `-${SWAP_ID:-0000000000}`; a router's priority is a band digit
  followed by it (2 the API paths, 1 the pages). A middleware whose settings
  change gets a new name. A router that two containers define differently is
  dropped by Traefik.

**The old container is shut down, not killed.** The application is PID 1
(the image's command ends in `exec node dist/main`) and handles SIGTERM and
SIGINT (`src/common/shutdown/`). Before, nothing in it did: a PID 1 with no
handler is not terminated by SIGTERM, so every `docker stop` waited out its
grace period and ended in SIGKILL (exit code 137), with no shutdown hook run.
Now, on the signal:

1. every cron job is stopped and every BullMQ worker paused: nothing new
   starts;
2. the jobs and scheduled runs in flight finish, for at most 20 s;
3. the application closes (the HTTP server, then every shutdown hook: database
   and Redis clients disconnect), for at most 8 s, and the process exits 0.

That fits the 30 s the swap gives it (`--stop-grace 30`, and
`stop_grace_period` in the compose file); an idle container is gone in a
second or two. What is still running at the 20 s mark is not waited for: a
worker's job keeps its lock until the lock expires (30 s) and BullMQ's
stalled check on the other container's worker then puts it back in the queue
(webhook jobs are claimed in the database; the outbox can deliver an event a
second time under the same `x-event-id`), and a scheduled run is cut, its
cron lock staying until its TTL (5 to 10 minutes) — which is also what
happens to all of them if the process is killed outright.
`test/graceful-stop/run.sh` checks the first paragraph on the built image.

### Names

- `inite-billing-service`, `inite-billing-frontend`: always the live
  containers, so `docker exec inite-billing-service …` works as before. While
  the name moves (two renames, a few milliseconds) a new lookup of it on the
  docker network can fail once.
- The compose alias `billing-service` resolves to every API container, also
  one that is still starting. Nothing should depend on it during a deploy.

### When a deploy stops half-way

In every state below, **running the deploy workflow again is enough**: the
swap keeps the container named `inite-billing-service` as the live one (or
the newest running one if the name is free), removes any other container of
the service, and swaps afresh. To look, on the host:

```bash
docker ps -a --filter label=com.docker.compose.service=billing-service \
  --format '{{.Names}}\t{{.Status}}\t{{.CreatedAt}}'
```

- **Two running, the new one not yet named** (the other is
  `inite-billing-service-billing-service-N`): Traefik already sends requests
  to the newer one. Back to the old one: `docker rm -f` the unnamed one.
- **Renamed, the old one still running**
  (`inite-billing-service-retiring-<id>` is idle): stop and remove it.
- **Nothing running**: `docker start` the newest stopped one; if none is
  left, in the project directory:

  ```bash
  SWAP_ID=$(date +%s) docker-compose up -d --no-deps billing-service
  docker rename "$(docker-compose ps -q billing-service)" inite-billing-service
  ```

### Going back to the in-place deploy

Revert the commit that introduced the swap. Its merge is a full deploy with
the previous workflow: it writes the previous compose file (with
`container_name`), runs `docker-compose down` (which removes every container
of the project, renamed ones included) and `up -d`. That deploy has the gap
again; nothing has to be cleaned up on the host by hand.

### Trying it

`test/deploy-swap/run.sh` starts a Traefik 3.0 with the host's provider
settings and `deploy/docker-compose.prod.yml` with stand-in images, puts a
constant load on it, deploys several times and fails unless no request
through the edge failed, the revision changed, a release that never becomes
healthy left the old one serving, and one container per service is left. CI
runs it (job `deploy-swap`) when the deploy files change.

```bash
test/deploy-swap/run.sh swap 3       # the procedure above, three deploys
test/deploy-swap/run.sh inplace 3    # the old way, for comparison
FIRST_COMPOSE=test/deploy-swap/compose.before-swap.yml test/deploy-swap/run.sh swap 1
```

## Database

- Postgres must support the `vector` extension (`pgvector/pgvector` image, or
  RDS/Cloud SQL/Neon which ship it). **Verify before deploying the embeddings
  migration** — `prisma migrate deploy` runs `CREATE EXTENSION vector`. Local
  compose / CI use `pgvector/pgvector:pg15`; the shared production Postgres runs
  `pgvector/pgvector:pg14`.
- Migrations are append-only and applied automatically: by the deploy,
  before the new container starts, and at every container start
  (`scripts/migrate.sh`, which runs `prisma migrate deploy`). The previous
  release keeps serving on the new schema for about a minute, so a migration
  must be one it can work with (see the deploy section above).
- Backups: the `billing` schema is the money ledger — treat it accordingly.

## Feature flags & rollout order

Everything new ships **dark**. Recommended enable order:

| Step | Flag(s) | Prerequisites | Verify |
|---|---|---|---|
| 1. Assistant | `ANTHROPIC_API_KEY` (+`ANTHROPIC_MODEL`) | — | chat streams in dashboard; `assistant_tool_calls` rows appear |
| 2. Email | `RESEND_API_KEY`, `EMAIL_FROM`, then `NOTIFICATIONS_EMAIL_ENABLED` on at `/admin/outreach` | Resend account, domain verified (SPF+DKIM), `RESEND_WEBHOOK_SECRET` + webhook `POST /v1/notifications/webhooks/resend` | `POST /v1/admin/outreach/test-email` lands in an inbox; delivery status flips to `delivered` |
| 3. Outreach | `OUTREACH_TRIGGERS=abandoned_checkout`, then `OUTREACH_ENABLED` on at `/admin/outreach` | step 2 | `/admin/outreach` shows sends; then add `dunning,winback,trial_ending` |
| 4. Embeddings | `EMBEDDINGS_ENABLED=true`, `OPENAI_API_KEY` | pgvector live | `GET /v1/products/search?q=` returns scored results |
| 5. Risk blocking | `RISK_BLOCKING_ENABLED=true` | weeks of monitor-only data; check false-positive rate in `/admin/risk/stats` | flagged checkouts blocked |
| optional | `RECS_LLM_EXPLAIN=true` | — | offer cards show one-line explanations |

Kill switches work instantly — flipping a flag off stops the surface without
redeploys (env change + restart). Email and outreach are runtime settings: no
restart either, see below.

## Sending switches (`NOTIFICATIONS_EMAIL_ENABLED`, `OUTREACH_ENABLED`)

Whether email goes out and whether the outreach sweep runs are runtime settings, changed on
`/admin/outreach` (or `PUT /v1/admin/notifications/settings`, operator only), not environment
variables. Both are off until an operator turns them on.

| Setting | Off (default) | On |
|---|---|---|
| `NOTIFICATIONS_EMAIL_ENABLED` | A queued email is marked `skipped` (`email_disabled`); nothing is handed to the mail provider. It is not sent later. | Email is handed to the provider (`RESEND_API_KEY` and `EMAIL_FROM` must be set). |
| `OUTREACH_ENABLED` | The sweep queues nothing; a message already queued is skipped as `kill_switch`. | The sweep queues messages for the triggers in `OUTREACH_TRIGGERS`. |

- The environment variables of the same names are no longer read. An installation that had them
  set to `true` sends nothing after it upgrades until an operator turns the settings on: do that
  right after the deploy. Email queued in between is marked `skipped` and is not sent afterwards.
- Each process re-reads the settings when its copy is older than 15 s, so a change reaches every
  instance within that time (at once on the instance that took the change).
- The settings are kept in Redis. If they cannot be read, the last value read stays in force. A
  process that has never read them does not assume off: the email or outreach job fails and is
  retried, and the outreach sweep waits for its next run. Without `REDIS_URL` the settings live
  in the one process and are off again after a restart.
- A change is recorded as a `setting.changed` security event per switch (old and new value) and
  logged: `sending settings set: NOTIFICATIONS_EMAIL_ENABLED=true OUTREACH_ENABLED=false`.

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
- A second rule does not depend on the mode either: the operator claim is
  honoured on a person's token only. On a token whose subject is an OAuth
  client acting as itself or an agent on its own identity it names nobody,
  and the operator routes refuse it.
- Whether such a token may use a route for a signed-in person is the mode's
  to say, like any declared policy: in `observe` it goes through and is
  counted with the reason `subject_not_person` (on `/mcp` and the gateway:
  `subject_not_admitted`), in `enforce` it is refused.
- The mode can be overridden per route group (the first path segment after
  `/v1`: `checkout`, `subscriptions`, `admin`, ...), so enforcement can be
  switched on one group at a time.
- One limit is switched by the same setting without being a policy: top-ups
  started for one wallet address on `POST /v1/public/fund/:address/pix|card`
  (10 in the clock hour, 30 in the day, card and PIX together). Under the mode
  of the group `public`: `off` counts nothing, `observe` lets the request
  through and counts it as a would-deny with the reason `fund_address_limit`,
  `enforce` answers 429 `rate_limited` with `Retry-After`. If the store cannot
  be reached the request goes through.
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
- A policy with no marker is what the guards on the route hold, in every
  mode, with one exception: whose token it is. A token whose subject is not
  a person passes the guards of a route for a person and is held by the mode
  of the route's group (counted as `subject_not_person`, on `/mcp`
  `subject_not_admitted`; refused in `enforce`). Read those two reasons
  before switching any group to `enforce`.
  `test/access-policy-doors.spec.ts` asks every such route as every kind of
  caller through its real guards and fails when the guards admit a caller
  the policy does not name, or refuse one it does, that exception aside.
- A policy marked `{ enforced: false }` is a target: the guards on that route
  admit more callers than it names, and only the mode of its group decides
  what happens to them. `test/access-policy.targets.json` lists those routes
  and only shrinks. The targets, with the would-deny reason to read before
  the group is switched to `enforce`:

  | Group | Route | Caller the guards still admit | Reason counted |
  |---|---|---|---|
  | `affiliates` | `POST /v1/affiliates`, `POST /v1/affiliates/me/withdraw` | a person whose e-mail is not confirmed | `email_not_verified` |
  | `subscriptions` | `POST /v1/subscriptions/trial` | a person whose e-mail is not confirmed | `email_not_verified` |
  | `orders` | `POST /v1/orders/me/claim-guest-purchases` | a person whose e-mail is not confirmed (the handler moves nothing for them) | `email_not_verified` |
  | `subscriptions` | `GET /v1/subscriptions/user/:userId` | a person's session (the handler answers for their own id only) | `service_credential_required` |
  | `credits` | `GET /v1/credits/:userId` | the same | `service_credential_required` |
  | `entitlements` | `GET /v1/entitlements/:userId` | the same | `service_credential_required` |
  | `recommendations` | `GET /v1/recommendations/:userId` | the same | `service_credential_required` |
  | `mcp` | `ALL /mcp/s/:slug` | a first-party session with no `act` | `audience_mismatch` |

## Metrics and request ids

`GET /metrics` answers in the Prometheus text format. It has the door of
`GET /health/backlog`: a scraper presents a service's `x-api-key`, a person has
to be an operator. Nothing in a label names a person, an order, an amount or
an address: a label is a route pattern, an event type, a rail or an outcome.

| Metric | What it counts |
|---|---|
| `http_request_duration_seconds{method,route,status_class}` | Every HTTP request, timed under the pattern of its route (`/v1/orders/:id`). A path no route answers is `route="unmatched"`. |
| `billing_events_total{event,outcome}` | A committed `billing.*` event the outbox is done with: `delivered` to its service, or `no_recipient` (no owning service, or one that is inactive or has no webhook URL). `billing.payment.succeeded`, `billing.payment.refunded`, `billing.credits.granted` and the rest are read here. |
| `billing_event_delivery_failures_total{event,reason}` | One failed attempt to deliver an event: `http_status`, `no_answer`, `url_rejected` (the SSRF guard), `secret`. |
| `billing_webhook_jobs_total{rail,outcome}` | Provider webhook jobs the queue `completed` or `failed` (each failed attempt counts). |
| `security_events_total{event,outcome}`, `security_event_write_failures_total{event}` | Security events written, and those whose row could not be stored. |
| `billing_backlog_items{queue,state}`, `billing_backlog_oldest_pending_seconds{queue}` | The counts of `/health/backlog`, read at the scrape. Left out when the database does not answer. |
| `process_uptime_seconds`, `process_resident_memory_bytes`, `nodejs_heap_used_bytes`, `nodejs_eventloop_lag_p99_seconds` | The process. |

The counters are per process and start at zero on a restart; `rate()` and
`increase()` take care of that. With several API containers each is scraped on
its own.

Every response carries `X-Request-Id`, and the log lines of the request carry
it as `[req:<id>]`. A provider webhook is processed by a queue worker after the
request has been answered: the job takes the request's id along, so the
worker's lines for that webhook carry the same id. A job the recovery sweep
queued has none.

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
- **Provider webhooks that fail**: a stored webhook is processed up to five
  times by the queue (2, 4, 8, 16 s apart; `WEBHOOK_JOB_OPTIONS`), then again
  by the recovery sweep every half hour until it is six hours old. After the
  queue's first five attempts an operator item `webhook_failed` is written.
  Past six hours it stays `failed` until the provider sends it again. Events
  that are not moving:

  ```sql
  SELECT rail, webhook_id, event_type, entity_id, status, attempts,
         received_at, processed_at AS last_attempt_at, left(last_error, 200) AS last_error
  FROM billing.webhook_events
  WHERE status = 'failed'
     OR (status = 'received' AND received_at < now() - interval '5 minutes')
     OR (status = 'processing' AND coalesce(processed_at, received_at) < now() - interval '10 minutes')
  ORDER BY received_at;
  ```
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

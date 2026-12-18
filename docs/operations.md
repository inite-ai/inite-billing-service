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
- **Assistant abuse**: chat is throttled 10/min/user; the tool loop caps at 5
  iterations; admin tools require the `admin` role from the JWT.
- **Provider credentials** live in `payment_providers.config` — rotate via
  the admin UI, not env.

## The family demo

INITE Auth issues read-only demo tokens for «Atlântica Group (demo)»
(`demo: true`, `org_id` `a7a71c00-de00-4000-8000-000000000001`). Billing reads
such a token as the demo tenant, `org:<that id>` (`src/common/demo-tenant.ts`, guards in
`src/common/demo.ts`): it
sees that subscriber's plans, orders, entitlements and credits, has no
platform roles, and every write is refused with 403 `demo_read_only` by the
global `DemoReadOnlyInterceptor`, before any handler. Checkout, plan changes
and credit movements also refuse the demo tenant themselves, whoever calls
(a service key included). No outbox event, notification, outreach or funnel
event is ever created for it; the expirer and renewals skip it; admin totals
and the customer list leave it out.

The UI's door is `frontend` `/api/auth/demo` (`DEMO_ENABLED=1`). The fixtures
come from `prisma/demo-tenant/` (inactive `demo-atlantica-*` catalogue rows and
the tenant's rows under fixed ids): `npm run db:seed:demo-tenant` is a dry run;
`DEMO_TENANT_SEED=1 npm run db:seed:demo-tenant -- --apply` writes, and a
re-run only moves the dates forward.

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
4. Add provider credentials via the admin UI (`payment_providers`).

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

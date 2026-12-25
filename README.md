<p align="center">
  <a href="https://billing.inite.ai">
    <img src="assets/banner.png" alt="INITE Billing — payment-rail-agnostic, AI-first billing gateway" width="100%">
  </a>
</p>

<h1 align="center">INITE Billing Service</h1>

<p align="center">
  <b>One self-hosted service for the whole money lifecycle: checkout, subscriptions, metered credits and entitlements<br>over Stripe, crypto, app stores and regional rails. People pay it, and so do AI agents.</b>
</p>

<p align="center">
  <a href="https://github.com/inite-ai/inite-billing-service/actions/workflows/ci.yml"><img src="https://github.com/inite-ai/inite-billing-service/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/inite-ai/inite-billing-service/releases/latest"><img src="https://img.shields.io/github/package-json/v/inite-ai/inite-billing-service?label=release&color=8b5cf6" alt="Latest release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-blue.svg" alt="License: AGPL-3.0"></a>
  <a href="https://hub.docker.com/r/mikefluff/inite-billing-service"><img src="https://img.shields.io/docker/pulls/mikefluff/inite-billing-service" alt="Docker pulls"></a>
  <a href="https://hub.docker.com/r/mikefluff/inite-billing-service/tags"><img src="https://img.shields.io/badge/image-arm64%20%7C%20amd64-2496ed.svg" alt="Image: arm64 | amd64"></a>
  <a href="https://github.com/inite-ai/inite-billing-service/stargazers"><img src="https://img.shields.io/github/stars/inite-ai/inite-billing-service?style=flat" alt="Stars"></a>
  <a href="https://scorecard.dev/viewer/?uri=github.com/inite-ai/inite-billing-service"><img src="https://api.scorecard.dev/projects/github.com/inite-ai/inite-billing-service/badge" alt="OpenSSF Scorecard"></a>
</p>

<p align="center">
  <a href="https://billing.inite.ai">Website</a> ·
  <a href="https://billing.inite.ai/docs">Docs</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#three-calls">Three calls</a> ·
  <a href="#what-ships">What ships</a> ·
  <a href="#ai-agents-and-money">Agents</a> ·
  <a href="#how-it-compares">Compare</a> ·
  <a href="CONTRIBUTING.md">Contributing</a>
</p>

---

Your product asks one question, *has this person paid for this?*, and makes
one call, *charge four credits*. Everything between that and a payment
provider lives here: the catalog, the checkout page, renewals and grace
periods, a credit ledger, access rights, refunds, and the events your service
hears about them. Each payment provider is an adapter behind one state
machine, so adding PIX or a stablecoin does not touch your product.

```mermaid
flowchart LR
  you["Your product"] -- "sessions · consume · entitlements" --> api
  agent["AI agent"] -- "x402 · MCP" --> api
  subgraph billing["INITE Billing"]
    api["/v1 API · checkout page · MCP"] --> sm["Payment state machine<br/>created → open → paid"]
    sm --> grants["Subscriptions · credits · entitlements"]
    grants --> outbox["Outbox"]
  end
  sm <--> rails["Stripe · crypto · Apple · Google<br/>Lava · Hodle · ONE"]
  outbox -- "signed billing.* webhooks" --> you
```

## Quick start

Docker with Compose v2 and `openssl`. This runs the released image
(`linux/amd64`, `linux/arm64`) with Postgres and Redis. No clone, no build.

```bash
mkdir inite-billing && cd inite-billing
curl -fsSLO https://raw.githubusercontent.com/inite-ai/inite-billing-service/main/docker-compose.quickstart.yml
cat > .env <<EOF
BILLING_VERSION=1.5
POSTGRES_PASSWORD=$(openssl rand -hex 24)
JWT_SECRET=$(openssl rand -hex 48)
KEY_SEAL_SECRET=$(openssl rand -base64 32)
EOF
docker compose -f docker-compose.quickstart.yml up -d --wait
curl http://localhost:3000/health/ready
open http://localhost:3000/api   # Swagger (xdg-open on Linux)
```

Migrations run on boot. Payment-provider credentials are not environment
variables: add them in the admin UI.

<details>
<summary>Versions, sign-in and the assistant</summary>

- `BILLING_VERSION` takes `X.Y` (newest patch of that release) or `vX.Y.Z`.
  `:latest` follows the main-branch deploy, not a release.
- In this development setup billing checks HS256 tokens against `JWT_SECRET`
  and the issuer in `JWT_ISSUER` (default `http://localhost:3002`, the
  [auth quick start](https://github.com/inite-ai/inite-auth-service#quick-start)).
  Give both `.env` files the same `JWT_SECRET` to sign in through it.
  Production verifies RS256 against the JWKS at `AUTH_SERVICE_URL`.
- Add `ANTHROPIC_API_KEY` to `.env` for the assistant.
- Working on the code instead: [Run from source](#run-from-source).

</details>

## Three calls

Most integrations are these three.

**1. Sell something.** Create a session and send the buyer to `checkoutUrl`.
The same session carries an `x402Url` when an agent can pay it.

```bash
curl -X POST http://localhost:3000/v1/checkout/sessions \
  -H "Authorization: Bearer <jwt>" -H "Content-Type: application/json" \
  -H "idempotency-key: order-7421" \
  -d '{"priceCode": "club_member_monthly", "mode": "SUBSCRIPTION"}'
# → { "sessionId": "...", "checkoutUrl": "https://billing.inite.ai/checkout/..." }
```

**2. Meter usage.** One call charges credits by feature, units and model tier,
with quotas enforced.

```bash
curl -X POST http://localhost:3000/v1/credits/consume \
  -H "x-api-key: sk_..." -H "Content-Type: application/json" \
  -d '{"userId": "u-123", "featureCode": "ai.chat.tokens", "units": 15000, "modelTier": "haiku"}'
# → { "success": true, "remainingBalance": 940, "creditsCharged": 4 }
```

When the cost is not known until the model answers, reserve first and settle
by what was used: `POST /v1/credits/holds`, then `/holds/:id/settle`.

**3. Hear about it.** Billing posts signed events to your service's webhook
URL from a transactional outbox:

```
billing.payment.{succeeded,failed,refunded}
billing.subscription.{created,updated,payment_failed,cancelled,ended,plan_changed}
billing.entitlement.{granted,revoked}      billing.credits.{granted,revoked}
```

Each carries `x-billing-signature: sha256=HMAC(secret, "<timestamp>.<body>")`.
The full surface is in [docs/api.md](docs/api.md).

## What ships

| | |
|---|---|
| **Catalog and checkout** | Products and prices per service, a hosted checkout page in four languages (EN, RU, PT, ES), promo codes, idempotency keys, carts and open-amount lines, invoices a service issues and marks paid |
| **Payment rails** | Stripe, crypto (TRON, TON, Solana, Ethereum, Base, BNB Chain, Polygon, Arbitrum, Optimism, Avalanche), Apple in-app purchase, Google Play, Lava, Hodle and ONE. One `PaymentRailAdapter` interface; credentials stored in the database; webhooks verified for signature, amount and currency |
| **Subscriptions** | Trials, grace periods, renewals, plan changes now or at period end, cancel and resume, lifecycle events |
| **Credits and metering** | A ledger (grant, consume, hold, settle, refund), a feature registry with per-model-tier rates, windowed quotas with soft-cap warnings, usage analytics |
| **Entitlements** | Access granted on payment, revoked on refund or expiry, one query per user |
| **Agents and wallets** | x402 on every checkout session, the INITE wallet (USDC on Base under a passkey) with per-agent limits, wallets agents own, a gateway that charges for calls to your MCP server |
| **Commitments** | Money held against a promise and released, refunded or sent to a charity. See [docs/commitments.md](docs/commitments.md) |
| **Retention** | Multi-level affiliates with NET-15 payouts, funnel tracking, dunning, win-back and abandoned-checkout outreach written by an LLM, email and in-app notifications |
| **Assistant** | A Claude chat with role-gated tools; anything that writes is proposed, then confirmed by a person before it runs |
| **Risk** | Velocity, outlier and failed-burst heuristics, monitor-only by default, with an admin review queue |
| **UI** | A Next.js admin (22 pages) and a user dashboard |
| **Operations** | Append-only migrations, an SSRF guard on outbound calls, sealed private keys, secret scanning, CodeQL and OpenSSF Scorecard in CI. See [SECURITY.md](SECURITY.md) |

New subsystems ship behind feature flags that default off; the rollout order
is in [docs/operations.md](docs/operations.md).

## AI agents and money

Four ways an agent meets money here. Each has a guide.

| You want | How it works | Guide |
|---|---|---|
| **Agents to pay your checkout** | Every session returns an `x402Url`. The agent asks it, gets `402` with the terms, signs a USDC transfer on Base, and the order settles like any crypto payment | [docs/x402.md](docs/x402.md) |
| **People's agents to spend safely** | A person opens an INITE wallet under a passkey; billing cannot move the money. They approve an agent with per-payment, daily and monthly limits, and the agent pays x402 sites through `/mcp/wallet` | [docs/wallet.md](docs/wallet.md) |
| **Agents with their own wallet** | An agent registers with INITE Auth, opens a wallet whose key is its own, and pays by stamping the request billing prepares. An agent that cannot keep a key lets INITE keep it | [docs/wallet.md](docs/wallet.md) |
| **To charge for your MCP server** | Register it and agents call it at `/mcp/s/<slug>`. The gateway checks the caller can pay, forwards the call unchanged, charges credits or takes x402, and answers an unpaid call with a checkout link | [MCP gateway](https://billing.inite.ai/docs/mcp-gateway) |

A site a person has allowed once can also charge their wallet in one step:
`POST /v1/checkout/sessions/:id/pay-from-wallet`.

## How it compares

| | INITE Billing | Stripe Billing | Lago | Kill Bill |
|---|---|---|---|---|
| Runs where | Your servers, AGPL-3.0 | Stripe's | Your servers, AGPL-3.0 | Your servers, Apache-2.0 |
| Collects the payment | Itself, through seven rail adapters | Through Stripe only | Hands it to Stripe, Adyen or GoCardless | Through gateway plugins |
| Usage metering | A credit ledger: tier rates, quotas, holds | Meters and usage records | High-volume event aggregation | Usage plans |
| Tax, invoice documents, revenue recognition | **No.** An invoice is a record of a paid order with the provider's receipt | Yes | Invoicing yes | Invoicing yes |
| History | New, small surface | Mature | Established | In production for over a decade |

Pick Stripe Billing if you want nothing to run and need tax and revenue
recognition. Pick Lago if your problem is aggregating millions of usage events
into invoices. Pick this if you need several payment rails, credits and access
rights behind one API you host, or you want AI agents to pay through x402 and
wallets with limits.

## Part of the INITE Triad

[INITE Auth](https://github.com/inite-ai/inite-auth-service) issues the tokens
that Billing and [INITE Brain](https://github.com/inite-ai/inite-brain-service)
verify. The rules between them are
[the Triad contract](https://github.com/inite-ai/inite-triad/blob/main/docs/compatibility.md),
and one compose file runs all three:
[inite-ai/inite-triad](https://github.com/inite-ai/inite-triad). Billing also
runs on its own with any issuer of compatible tokens.

## Run from source

```bash
git clone https://github.com/inite-ai/inite-billing-service.git
cd inite-billing-service
npm install

cp env.example .env           # set JWT_SECRET and KEY_SEAL_SECRET
docker compose up -d postgres redis

npm run prisma:migrate:deploy # apply the committed migrations
npm run db:seed               # optional: a demo catalog
npm run start:dev             # API on :3000, Swagger at /api

cd frontend && npm install && npm run dev   # UI on :3001
```

Or open the repository in a Codespace: Node 22, Postgres, Redis, dependencies
and migrations are ready when it starts. The full walkthrough is in
[docs/getting-started.md](docs/getting-started.md).

## Documentation

Rendered, with diagrams: **[billing.inite.ai/docs](https://billing.inite.ai/docs)**.

**Guides:** [Sell your first subscription](https://billing.inite.ai/docs/quickstart) ·
[Meter AI usage with credits](https://billing.inite.ai/docs/metering-credits) ·
[Gate access with entitlements](https://billing.inite.ai/docs/entitlements) ·
[Receive billing events](https://billing.inite.ai/docs/webhooks) ·
[Take crypto](https://billing.inite.ai/docs/crypto) ·
[Charge for your MCP server](https://billing.inite.ai/docs/mcp-gateway) ·
[Agents pay: x402 and the wallet](https://billing.inite.ai/docs/wallet) ·
[Go to production](https://billing.inite.ai/docs/going-live)

| In this repository | What's inside |
|---|---|
| [docs/getting-started.md](docs/getting-started.md) | Local setup, environment, migrations, running tests |
| [docs/architecture.md](docs/architecture.md) | Module map, the payment state machine, event flows, data model |
| [docs/api.md](docs/api.md) | The REST surface, authentication, outbox events, examples |
| [docs/problems.md](docs/problems.md) | Errors as RFC 9457 problem documents: the members and the codes |
| [docs/ai-features.md](docs/ai-features.md) | Assistant, actions, outreach, metering and holds, risk, insights |
| [docs/x402.md](docs/x402.md) · [docs/wallet.md](docs/wallet.md) | Getting paid by agents; the INITE wallet, agents and their limits |
| [docs/open-product.md](docs/open-product.md) · [docs/commitments.md](docs/commitments.md) | Open-amount lines and invoices; money held against a promise |
| [docs/operations.md](docs/operations.md) | Deploy, feature flags and rollout order, adding a payment rail |
| [SECURITY.md](SECURITY.md) | Threat ledger, known limitations, reporting a vulnerability |
| [AGENTS.md](AGENTS.md) | Rules, zones, gates and module map for AI coding agents and people |

## Contributing

[![Open in GitHub Codespaces](https://github.com/codespaces/badge.svg)](https://codespaces.new/inite-ai/inite-billing-service)

**With an AI agent.** Open the repository in your agent and say `/contribute`
(Claude Code), or "read AGENTS.md and help me add …" (Cursor, Codex, Copilot,
Gemini CLI, Windsurf). [AGENTS.md](AGENTS.md) holds the rules, the risky zones
and the exact CI gates the agent runs before it opens a pull request. To
propose something without writing code: `/spec-idea`, or the *Product idea*
issue form.

**By hand.** Changes reach `main` only through pull requests; `build-test` is
a required check and titles follow Conventional Commits, from which
release-please cuts versions and the changelog.
[CONTRIBUTING.md](CONTRIBUTING.md) has the hard bars: tests for money paths,
exact `Decimal` arithmetic, backwards-compatible public contracts, append-only
migrations.

A first task: [`good first issue`](https://github.com/inite-ai/inite-billing-service/issues?q=is%3Aopen+label%3A%22good+first+issue%22).
A vulnerability: privately, as [SECURITY.md](SECURITY.md) describes.

## License

[AGPL-3.0](LICENSE).

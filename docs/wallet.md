# INITE wallet

A person's own USDC on Base, opened from their INITE ID account. Billing opens
it and shows it. Only the person's passkey can move money out of it, and so
can their AI agents within the limits the person approved with that passkey. The full
design, with agents, is in `docs/design/agent-wallet.md`.

## Who holds what

| What | Where | Who can use it |
|---|---|---|
| The wallet's key | Turnkey, in a sub-organization of our organization | Only the sub-organization's root user: the person's passkey |
| The passkey | The person's devices (RP ID `inite.ai`) | The person |
| Billing's Turnkey key | Billing's database (`x402_relayer_keys`) | Billing, in our organization only: open a sub-organization, relay signed USDC authorizations |

Turnkey keeps sub-organizations apart, so billing's key has no standing
inside a wallet. The wallet is opened with no email, SMS or OTP sign-in:
there is no way in but the passkey.

## What the person does (INITE ID → account)

- **Open.** The browser makes a passkey for `inite.ai`; billing asks Turnkey
  for a sub-organization with that passkey as its only root user and one
  Ethereum account. Turnkey is not told who the person is.
- **Top up.**
  - From any wallet or exchange: USDC on Base to the address.
  - From a wallet extension in the browser: the funding page finds it
    (EIP-6963) and asks it for an ordinary USDC transfer on Base to the
    address (`frontend/lib/own-wallet.ts`). Billing is not involved.
  - By PIX: billing opens a Hodle deposit with `asset: USDC, network: base`
    and the wallet's address. Hodle converts the reais and delivers USDC to
    the address. Its webhooks (`externalId` starting with `wallet-`) are only
    recorded; there is no order to settle.
  - By card: an order paid out of the treasury, see "Card top-ups" below.
- **Withdraw.** Billing prepares a USDC `transferWithAuthorization` from the
  wallet and the Turnkey request that signs it. The browser stamps that exact
  request with the passkey; billing passes it to Turnkey unchanged, gets the
  signature and sends it through the relayer, which pays the network fee.
  The wallet needs no ETH.

Billing never receives the money and has no key that can spend it.

## API

`/v1/wallet`, with the person's INITE access token. A token an agent holds for
the person (`act` in it) is refused: agents pay within their grant, they do
not manage the wallet.

| Request | What it does |
|---|---|
| `GET /v1/wallet` | The wallet, balance, recent top-ups and withdrawals; `canOpen`, `canWithdraw`, `topups.pix` |
| `POST /v1/wallet` | Open, with `{ passkey: { challenge, credentialId, clientDataJson, attestationObject, transports } }` (base64url) |
| `POST /v1/wallet/topups/pix` | `{ amount }` in reais, R$5–5 000; returns the PIX code |
| `GET /v1/wallet/topups/:id` | The top-up as Hodle reports it |
| `POST /v1/wallet/withdrawals` | `{ to, amount }`; returns `request` to stamp and the passkey's `credentialId` |
| `POST /v1/wallet/withdrawals/:id/confirm` | `{ stamp }`: the `X-Stamp-WebAuthn` value for `request` |

A withdrawal waits 15 minutes for the passkey. At most 10 withdrawals a day
per wallet, at least 0.01 USDC each; relayer fees count towards the x402 daily
budget.

## Sites charging the wallet

A person allows a site (a billing service) to charge the wallet for that site's own checkout sessions, up to a limit per payment and per calendar month (`wallet_merchants`).

- **The "INITE checkout" user.** It is made once per wallet, in the same two passkey stamps as an agent's (`wallet_agents.kind = 'checkout'`). Its policy signs USDC `TransferWithAuthorization` on Base only to billing's receiving wallet on Base (`eth.eip_712.message['to']`), at most 1 000 USDC. If the receiving wallet changes in admin, the policy no longer matches and has to be made again.
- **`POST /v1/checkout/sessions/:id/pay-from-wallet`** (service key, `{ userId, returnTo? }`):
  1. checks the session is the caller's (the product's service) and the person's;
  2. opens the session's Base USDC invoice;
  3. checks the site's per-payment limit, the month's spending (under a lock) and the balance;
  4. signs the invoice's exact amount with the checkout user and relays it.

  It answers 200 `confirming`, 409 `needs_approval` with `reason` and `approveUrl`, or 404.
- **`approveUrl`** is `https://auth.inite.ai/account/wallet/approve?service=&session=&returnTo=`. The page uses the person's endpoints:
  - `GET /v1/wallet/sites/:service?session=`
  - `POST /v1/wallet/checkout/approve`, then `…/confirm`
  - `PUT /v1/wallet/sites/:service { perPayment, monthly }`
  - `POST /v1/wallet/sites/:service/pay { sessionId }`
  - `DELETE /v1/wallet/sites/:service`
  - `GET /v1/wallet/sites`

## AI agents

An agent pays from the wallet only after two approvals by the person:

1. **In INITE Auth**, on the consent screen, with a passkey. The agent's MCP
   client asks for the scope `wallet:pay`, which Auth turns into an
   `inite_wallet` grant with the default limits. The token names the agent in
   `act` (its `did:web`) and is issued for `/mcp/wallet` (`aud`).
2. **In the wallet**, from the account page, with the wallet passkey. The
   agent's first call records it as `pending`. The person sets its limits,
   prefilled from the grant, and stamps two Turnkey requests in their
   sub-organization:
   - `CREATE_USERS_V4`: the agent's user, with an API key billing generated
     for it (`wallet_agents`);
   - `CREATE_POLICY_V3`: that user may sign only EIP-712
     `TransferWithAuthorization` for USDC on Base, with
     `eth.eip_712.message['value'] <= per-payment limit`.

### Paying (`/mcp/wallet`, tool `pay`)

1. Billing requests the URL for the agent: https only, public addresses only,
   no redirects, the answer capped at 256 KB.
2. On `402` it reads the x402 terms (v2 header or v1 body) and takes the
   `exact` scheme in USDC on Base.
3. It checks:
   - `maxAmount`;
   - the per-payment limit;
   - the allowed sites (the URL's origin);
   - the allowed payees (the address the terms name), when the person listed
     any: the origin says who asked, `payTo` says who is paid;
   - the balance;
   - and, under a per-agent lock, the day (rolling 24 h) and month (calendar
     month, UTC) limits.

   Then it records the payment.
4. The agent's key signs the authorization in the person's wallet. Turnkey
   enforces the policy.
5. Billing repeats the request with `PAYMENT-SIGNATURE` (v2) or `X-PAYMENT`
   (v1) and returns the site's answer. The seller settles on chain.

When the site does not answer with success, billing asks the chain at once whether the authorization was used. If it was, the payment is `paid` and the answer says `paid.delivered: false`: the money moved and the site's answer did not arrive, so the agent repeats the request under the same `operationKey` or takes it up with the site, and does not pay again under a new key. Otherwise the payment is `refused` and stays counted against the limits until the chain says it can no longer be used: the nonce is unused in a block whose own time is two minutes past the end of the authorization. Then it is `expired` and counted no longer; found used, it is `paid`. A chain that cannot be read decides nothing, and the payment keeps its room.

**Repeating a payment: one key, one payment.** Supply one `operationKey` per intended purchase. With a key (16 to 128 characters) the nonce is a digest of the agent, the wallet, the method, the URL, the body, the asset, the payee, the amount and the key (`src/wallet/payment-binding.ts`). The same request under the same key signs the same nonce, which USDC settles once; billing finds the first payment's row, counts it once, and answers `paid.replayed: true` when it was already paid. The wallet also remembers the key itself (a digest of the wallet and the key). A repeat under the same key on other terms (another amount, payee or asset, another method, URL or body, or another agent of the same wallet) is refused with `operation_conflict` and nothing is signed, whatever became of the first payment: a seller that names another price on the repeat is asking for another payment, and the key was given for one. Check the outcome of the first payment; a different purchase needs a new key. Keys used before this rule are known by their nonce only.

**Payees.** With `payees` in the approval, the agent's Turnkey policy also requires `message['to']` to be one of them (at most 10), so the key cannot sign a transfer to another address whatever billing does.

### The record and the chain

Billing's rows for agent payments (`wallet_agent_payments` for an agent in a person's wallet, `wallet_payments` for an agent's own wallet) are compared with Base every minute (`src/wallet/agent-payments.sweeper.ts`), a batch of 25 of each kind at a time. The check reads the chain and changes rows; it signs and sends nothing.

- **A row with no end** (`signing`, `refused`) whose window is over becomes `paid` when its nonce is spent, or `expired` when it is unused in a block whose time is two minutes past the window. It no longer waits for the wallet's next payment, and an agent's own wallet, which had no such check, gets the same.
- **A `paid` row with no transaction** is looked up once, after its window: the transfer that spent its nonce is written on the row. If the nonce is unused and can no longer be used, the row is left `paid` and an operator item `agent_payment_not_on_chain` is written: the seller answered with success and took nothing. If the USDC nonce is spent and no transfer of that amount to that payee is found for a payment made in the last two hours, the item is `agent_payment_spent_without_transfer`.
- **An `expired` row** is looked up once: a spent nonce makes it `paid`, which is what the limits must count, with an operator item `agent_payment_expired_but_spent`.

Operator items are read at `GET /v1/admin/operator-items`, one per payment. A chain that does not answer decides nothing; the row is looked at again a minute later. The check has no settings: it is on wherever the wallet is.

**The whole picture at once.** `npm run wallet:chain-report` (`scripts/agent-payments-chain-report.ts`) prints, as JSON, every agent payment against Base: counts by ledger, recorded status and verdict, the USDC recorded as paid, the part of it the chain does not show, what the chain shows spent and the ledger does not call paid, and the rows that disagree (ids, nonces, addresses, amounts). It is read-only: its one database connection is set read-only before the first query, and on chain it calls view functions. It takes `DATABASE_URL`, optionally `BASE_RPC_URL` (otherwise the RPC in the crypto settings) and `--since <date>`.

### Stopping an agent

- **Revoke** in the account erases the agent's key in billing, so it can sign
  nothing from then on.
- Disconnecting the app in INITE Auth retires the agent's DID. Billing checks
  the DID document (cached for a minute) on every call and revokes on 410.

### Agent API (`/mcp/wallet`, MCP over streamable HTTP)

| Tool | |
|---|---|
| `wallet_balance` | Balance, limits, spent and left today and this month; while pending, where the person approves |
| `wallet_address` | Address on Base for top-ups |
| `pay` | `{ url, method?, headers?, body?, maxAmount, operationKey }` |
| `payments` | The agent's last 20 payments |

`GET /.well-known/oauth-protected-resource/mcp/wallet` is the RFC 9728
metadata: INITE Auth as the authorization server, scope `wallet:pay`.

### Shared budget for delegated agents

Only the person can read or change the budget. Use the account token for
the following routes. Billing gets the owner from the verified subject.

| Request | Effect |
| --- | --- |
| `GET /v1/wallet/agent-budget` | Read both caps. Each is null until configured. |
| `PUT /v1/wallet/agent-budget` | Set both, for example `{"daily":"0.03","monthly":"1"}`. |
| `DELETE /v1/wallet/agent-budget` | Clear both shared caps. Individual approvals remain in force. |

Use non-negative USDC strings with up to six decimals. Zero blocks new
reservations. Daily means the preceding 24 hours and monthly starts at
00:00 UTC on the first day of the month. Payments count by reservation
time. Unresolved signatures remain reserved across window boundaries until
reconciled. Previously issued authorizations can still settle after a change.

These caps cover delegated HTTP and MCP payments from one user wallet.
Checkout, personal withdrawals and self-owned agent wallets are separate.
Each agent still needs its own approval. A refusal reports
`over_wallet_daily_limit` or `over_wallet_monthly_limit`.

Use a fresh operation key for each new purchase, on `pay` and on
`sign_tool_payment` alike. Billing stores a wallet-scoped digest of the key
with every new reservation. Another agent attempting to sign the same key
gets `operation_conflict`, even if the terms changed. Older rows only have
nonce evidence. A replacement needs separate seller authorization to recover
a result. Sharing the payer grants no such access.

### Person API for agents

| Request | |
|---|---|
| `GET /v1/wallet/agents` | Agents, their requested and approved limits, spending |
| `POST /v1/wallet/agents/:id/approve` | `{ perPayment, daily, monthly, merchants?, payees? }` → the next request to stamp |
| `POST /v1/wallet/agents/:id/approve/confirm` | `{ stamp }` → the policy request next, then the active agent |
| `POST /v1/wallet/agents/:id/revoke` | Erase the agent's key |

## Agents with their own wallet

An AI agent with no person behind it can hold money too.

- **Identity.** It registers with INITE Auth on its own (RFC 7591, `private_key_jwt` with an inline P-256 `jwks`, grant `client_credentials`). Its tokens carry `sub = did:web:<auth host>:agents:dcr_<id>`, and the DID document at `<issuer>/agents/dcr_<id>/did.json` publishes its key. Auth never reaps such clients as unused.
- **Wallet.** `POST /v1/agent-wallet` with a token for `<billing>/v1/agent-wallet` (aud) and no `act`. Billing reads the key from the DID document (from the issuer only) and opens a sub-organization whose only root user is that key as a Turnkey API key (`API_KEY_CURVE_P256`). `wallets.owner_key` holds it; `credential_id` is null.
- **Paying.** `POST /v1/agent-wallet/payments { url, maxAmount, method?, headers?, body?, operationKey }` asks the seller, reads its x402 terms (exact, USDC on Base), checks `maxAmount` and the balance, and stores a `wallet_payments` row with the exact `SIGN_RAW_PAYLOAD_V2` body. The agent stamps it (X-Stamp, `SIGNATURE_SCHEME_TK_API_P256`); `…/confirm { stamp }` checks the stamp's key is the owner key, submits it unchanged, and repeats the seller's request with the signed payment. One prepared payment at a time; it expires with the authorization (≤10 min). One `operationKey` is one payment here too: the same key on other terms answers 409 `operation_conflict` (RFC 9457) and prepares nothing.
- **Withdrawals** use the same endpoints as a person's (`/v1/agent-wallet/withdrawals`), with the key stamp instead of the passkey's.
- Billing holds no key to these wallets, unless the agent asks INITE to keep it: `POST /v1/agent-wallet { custody: "inite" }`, or by default for an agent whose DID document has no P-256 key (registered with a client secret). Then billing makes the owner key (`wallets.owner_private_key`, kept like the agents' Turnkey keys and the relayer key) and stamps the agent's payments and withdrawals itself; `POST /payments` and `/withdrawals` are one call. No limits apply beyond the balance.
- MCP: `/mcp/wallet` takes a self-agent's token too (aud = the wallet resource, no `act`, no scope needed) and serves `wallet` (opens on first call), `pay`, `pay_confirm`, `withdraw`.
- Funding: `GET /v1/public/fund/:address` (balance, PIX available), `POST …/pix { amount }`, `GET …/topups/:id`, for any INITE wallet; the page is `/fund/<address>`. Throttled by caller; starting a top-up (`…/pix`, `…/card`) is also limited per wallet address, 10 in the clock hour and 30 in the day (UTC), under the access-policy mode of the group `public` (`observe`: counted as a would-deny with the reason `fund_address_limit`; `enforce`: 429 `rate_limited` with `Retry-After`; see operations.md). Nothing there moves money out.
- UI: `wallet_balance`, `wallet_address` and `wallet` declare `_meta.ui.resourceUri` and `openai/outputTemplate` = `ui://inite-wallet/wallet-v1.html` (`text/html;profile=mcp-app`, `wallet-widget.ts`), and return the data as `structuredContent` (with an SVG QR) plus text without it.
- Every wallet MCP tool is published with a title and all four behaviour hints.
- Card top-ups: product `inite-wallet-topup` (prices `inite-wallet-topup-usd-{10,25,50,100}`, grants nothing). `POST /v1/public/fund/:address/card { amount }` opens the order for the wallet's owner with `metadata.walletTopup.address`; a cron (every minute) pays paid ones out of the **treasury** (`treasury`, `treasury_payouts`, one payout per order): an EIP-3009 transfer signed by the treasury signer and relayed like a withdrawal. Setup (`POST /v1/admin/treasury`, admin): a sub-organization with a one-off root key that creates the signer user and its policy (USDC `TransferWithAuthorization` on Base, value ≤ `perTransfer`) and is never stored. `dailyLimit` (rolling 24 h) is billing's, counted under a per-treasury lock; over it a payout is `held`. Exactly once: one payout per order; each attempt's nonce and expiry are saved before signing; a failed, stuck or dropped attempt is retried only when USDC's `authorizationState` says its nonce was never used and its authorization has expired (so it can never execute); a used nonce marks it mined; after 5 attempts it is `held`. Fund the treasury address with USDC.

### An agent that is paid

x402 terms name an address (`payTo`), and nothing in x402 says whose it is:
anyone who can answer for an agent's URL can name any address. The agent's
DID document is the one thing only its key holder controls, so that is where
a payer looks.

- **The agent publishes.** `PUT /v1/agent-wallet/published` with
  `{ "published": true }` lets anyone look the wallet's address up by the
  agent's DID; `false` takes it back. Off until the agent says so: the link
  from a DID to a wallet is public once published, and it is the agent's to
  publish. `GET /v1/agent-wallet` shows the current choice.
- **Anyone reads.** `GET /v1/agent-payment-addresses?did=<did>` answers
  `{ did, addresses: [{ network, asset, address }] }`, with no sign-in. It
  answers 404 alike for an agent that published nothing, one with no wallet
  and a DID that is not an INITE agent's, so it does not say who holds a
  wallet.
- **The DID document points here.** INITE Auth adds a service entry of type
  `PaymentAddresses` to an agent's DID document, whose endpoint is that URL
  (when Auth is configured with billing's address).
- **The payer checks.** `pay` (the MCP tool, and `POST
  /v1/agent-wallet/payments`) takes `payeeDid`. With it, billing resolves the
  DID (did:web only), reads its `PaymentAddresses` entry, and pays only if the
  address in the terms is listed there for Base. Otherwise the answer is
  `payee_address_mismatch`, or `payee_unverified` when the DID could not be
  read; nothing is signed. The DID's host and the endpoint it names are
  fetched like a seller's URL: https, a public address, no redirects. A list
  must name the DID it is for, so an endpoint cannot vouch for another DID.
  Any agent can be checked this way, not only INITE's: the entry may also
  hold the list itself.

Without `payeeDid` nothing changes: the limits, the list of sites and the
list of addresses a person set still apply.

## Paying for an MCP tool call

`pay` fetches a URL and pays what it asks: the wallet makes the request. A
tool call on another MCP server is the agent's own to make. Its host holds
the connection and the credentials, and x402 puts the payment inside the
call, in `params._meta["x402/payment"]`. So for a tool call the wallet signs
and the agent sends:

1. On MCP `2026-07-28`, declare x402 support in the paid-calls extension on
   every request. With `methods: ["x402"]`, Billing quotes the catalogue and
   the call in atomic Base USDC. For example, `"20000"` means 0.02 USDC.
   A paid tool with no available x402 offer returns `unsupported_method`.
   Read the seller's `PaymentRequired` from `structuredContent`
   on a completed tool result with `isError: true`. The text contains the same
   JSON. The signed terms also appear under `result._meta["ai.inite/paid-calls"]`.
   Older hosts can still pass `error.data` from the legacy `-32402` challenge.
   Never sign from an error code or a human-readable message alone.
2. It gives the terms to the wallet's tool `sign_tool_payment`, with the
   server's URL, the tool, the arguments, `maxAmount` and an `operationKey`
   of 16 to 128 letters, digits, hyphens or underscores, new for each call.
3. The wallet checks what `pay` checks (the site and payee lists, `maxAmount`,
   the per-payment limit, the day and the month, the balance, `payeeDid`),
   signs, and returns `meta`.
4. The agent merges `meta` into the call's `params._meta` and sends the call
   again. `meta` holds the payment, with the key as its `payment-identifier`,
   and the paid-calls authorization (`max`, the key, `method: "x402"`).

When the server states its terms with a hash (`ai.inite/paid-calls`), the
wallet checks them before it signs: the hash is the terms', the tool and the
arguments are this call's, the amount and the payee are the ones in the
payment. Otherwise it refuses with `terms_mismatch`. The hash goes back in
`meta`, so the server charges under those terms or refuses.

The payment is bound to the call: its nonce is a digest of the server, the
tool, the arguments, the terms and the key. The same call under the same key
signs the same payment again and is counted once.

**Recovering a paid tool call.** Generate one operationKey before signing and
persist it alongside the approved termsHash. The wallet puts the same value
in `params._meta["ai.inite/paid-calls"].operationKey` and the x402 payment
identifier. Receipt version 2 signs this key. The bound nonce uses SHA-256
over the canonical JSON object containing operationKey and termsHash.
Changing the field name changes the bytes. Do not re-sign an unresolved
purchase made before this change. Reconcile it with the seller first.

When discovery advertises `io.github.kingyewchoo/call-outcome`, the original
authenticated caller can send `io.github.kingyewchoo/get-outcome` with
`params.operationKey` and the usual MCP 2026-07-28 request metadata declaring
that extension. Send no payment. This experimental FSIG #20/#22 profile
only returns a retained signed answer for a confirmed x402 settlement.
Verify the original receipt and savedResult. Keep lookup fields outside
savedResult. An unknown outcome requires reconciliation before paying again.

The server returns `result.observation` outside the signed answer. Its
`source` is `retained-paid-calls`. The `window` covers one `current-record`
for the requested `operationKey` within this seller and authenticated buyer.
`checkedAt` records the server's UTC check time. `exhausted: true` means
the current lookup completed, including an empty or expired result. A read
failure leaves `exhausted: false`. Neither value covers historical records,
the tool's own ledger or later writes. An empty read remains `unknown`.

The wallet does not see the call, so it cannot say whether it was paid. The
payment is recorded as signed, counts against the limits, and is settled from
the chain once its authorization lapses: used is paid, unused is expired and
counted no longer. Nothing of the agent's credentials for the other server
passes through billing.

This is for an agent in a person's wallet. An agent with a wallet and key of
its own signs with that key.

## A price that is a maximum (`WALLET_UPTO_ENABLED`)

Some sellers do not know what a request will cost until it is done, and name
the most it can cost (x402's `upto` scheme). With the switch on, an INITE
wallet pays such a seller: it signs the maximum, and the seller settles what
the request did cost, never more. Off, such a price is reported to the agent
and not paid. A seller that offers an exact price as well is paid the exact
price.

- **What is signed.** A Permit2 transfer of USDC of at most the named amount,
  which only x402's proxy can move, to the seller's address, settled by the
  one address the seller named. A seller that names none is not paid.
- **The approval Permit2 needs.** Permit2 moves USDC only with the wallet's
  leave, and giving it is a transaction; an INITE wallet holds no ETH to
  send one. When the chain has no leave that covers the payment, the wallet
  signs one (an EIP-2612 permit) for exactly the payment's maximum, and the
  seller carries it to the chain (x402's `eip2612GasSponsoring`). A seller
  that does not say it will is refused: `permit2_not_approved`.
- **Limits.** `maxAmount`, the per-payment limit and the day and month are
  checked against the maximum, and the whole maximum counts against the day
  and month, whatever the seller settles. The answer to `pay` says
  `basis: "max"` and, when the seller reports it, `settled`: what it took.
- **One key, one payment.** Under an `operationKey` the nonce is the
  request's own digest, and the scheme is part of it: an exact payment and
  one priced as a maximum spend nonces in different contracts. A key belongs
  to the first payment made under it, so the same request priced the other
  way under the same key is refused with `operation_conflict`; it needs a
  key of its own.
- **An agent in a person's wallet** signs with a key whose Turnkey policy
  the person approved. A policy from an approval made while the switch was
  off allows exact payments only; the agent is told `upto_not_approved` and
  the person approves it again. With the switch on an approval makes three
  policies, one for each thing the key signs: the exact payment; a Permit2
  transfer of USDC under the same per-payment cap, through x402's proxy
  only, to the listed payees when there are any; and leave for Permit2, and
  nobody else, of at most that cap. Three and not one with an "or": Turnkey
  evaluates every clause of a policy, and one that reads a field the message
  at hand does not have is an error that voids the whole policy.
- **Approving again** first removes the policies of the earlier approval
  (one more passkey stamp, step `retire`), then makes the new ones. Policies
  only allow, and Turnkey allows what any one of them allows: an approval
  with a lower limit that left the old policy in place would lower nothing
  there.
- **An agent with its own wallet and key** gets `scheme: "upto"` in what
  `pay` prepares, and a second request, `permitRequest`, when the leave is
  needed. It stamps both and sends `stamp` and `permitStamp` to confirm. With
  an INITE-kept key `pay` does all of it in one call.

The policies for `upto` are written from Turnkey's policy language
reference and have not been run against Turnkey. If Turnkey refuses one,
approving an agent fails at the policy step while the switch is on; if it
accepts them and one does not match, that kind of payment fails with
`signing_failed` and the others are unaffected. Try an approval and one
payment of each kind on a test wallet before switching it on for everyone.

## Setup

Nothing beyond x402's Turnkey setup (docs/x402.md): the same organization,
API user and key, plus the **INITE wallets** policy from the admin page. PIX
top-ups need the Hodle rail active, and Hodle delivery of USDC on Base to
external addresses enabled on our Hodle account.

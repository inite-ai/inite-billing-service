# Changelog

## [2.0.0](https://github.com/inite-ai/inite-billing-service/compare/inite-billing-service-v1.5.0...inite-billing-service-v2.0.0) (2026-12-30)


### ⚠ BREAKING CHANGES

* **billing:** use operationKey for wallet payments and recover settled MCP calls

### Features

* **access:** compare every request with its route's declared policy, recording only ([#386](https://github.com/inite-ai/inite-billing-service/issues/386)) ([c5f495b](https://github.com/inite-ai/inite-billing-service/commit/c5f495b1ce33fd7e0cf8cee82f77d45dc52da838))
* **access:** declared policies are checked against the guards, 66 targets dropped ([#438](https://github.com/inite-ai/inite-billing-service/issues/438)) ([1626666](https://github.com/inite-ai/inite-billing-service/commit/162666679534dfcc58a72dc510f3de398065af25))
* **api:** a runtime switch for the old error members, on by default ([#392](https://github.com/inite-ai/inite-billing-service/issues/392)) ([99ebc34](https://github.com/inite-ai/inite-billing-service/commit/99ebc347952372b8d7c4ce8ef9ae33e7bf9552bf))
* **api:** errors are RFC 9457 problem documents, the old members kept ([#390](https://github.com/inite-ai/inite-billing-service/issues/390)) ([b573eb9](https://github.com/inite-ai/inite-billing-service/commit/b573eb93782a56f0cadac531314975e535c07547))
* **assistant:** a per-person budget of requests and tokens on the chat ([#397](https://github.com/inite-ai/inite-billing-service/issues/397)) ([5a77607](https://github.com/inite-ai/inite-billing-service/commit/5a776074c874faff85c31e7628e17bf9f1cb1781))
* **auth:** tokens are checked against INITE Auth's revocation feed before they are admitted ([#405](https://github.com/inite-ai/inite-billing-service/issues/405)) ([b7deefa](https://github.com/inite-ai/inite-billing-service/commit/b7deefa66dad1faaab4bf0a7f7a55fac73fd936d))
* **billing:** use operationKey for wallet payments and recover settled MCP calls ([98f18de](https://github.com/inite-ai/inite-billing-service/commit/98f18de9b8cb475b69faa7706661a87267101357))
* **catalog:** the family's rules on a service's own catalogue path ([4a9fc73](https://github.com/inite-ai/inite-billing-service/commit/4a9fc737ce9363c21afa1b77efecc7cf328af815))
* **checkout:** pay a Base USDC invoice from a wallet extension in the browser ([a5e2748](https://github.com/inite-ai/inite-billing-service/commit/a5e2748fe7a62183d455e42876ca75816b5df85c))
* **checkout:** pay a Base USDC invoice from a wallet extension in the browser ([5d2a244](https://github.com/inite-ai/inite-billing-service/commit/5d2a2440af9080f562429595c8dcddc4b80c452d))
* **commitments:** money held against a promise (Break3 stakes) ([#263](https://github.com/inite-ai/inite-billing-service/issues/263)) ([49d5ea6](https://github.com/inite-ai/inite-billing-service/commit/49d5ea6239ba4be1e6c282185a0731526b925c8c))
* **credits:** a service holds credits before an LLM call and settles by what it used ([72b58fa](https://github.com/inite-ai/inite-billing-service/commit/72b58fa02089508840c9c5e703bf627c3679435d))
* **credits:** a service holds credits before an LLM call and settles by what it used ([53490fa](https://github.com/inite-ai/inite-billing-service/commit/53490fa2ea5c9b0bbc2087e698a6b682756a2b1b))
* **credits:** POST /v1/credits/consume charges once per idempotencyKey ([#406](https://github.com/inite-ai/inite-billing-service/issues/406)) ([5f91d54](https://github.com/inite-ai/inite-billing-service/commit/5f91d5458dc531bdec608327ec69dd75bc73eeb5))
* **frontend:** adopt the family access model ([#404](https://github.com/inite-ai/inite-billing-service/issues/404)) ([e2824a3](https://github.com/inite-ai/inite-billing-service/commit/e2824a3754adeb158dddc1b83fe1936a1436898d))
* **mcp:** a price that is a ceiling, paid by use, and x402's upto scheme ([bf97b18](https://github.com/inite-ai/inite-billing-service/commit/bf97b18dfc5fffd1b930d5de2ae94cbbb0d3a516))
* **mcp:** a price that is a ceiling, paid by use, and x402's upto scheme ([33ccec4](https://github.com/inite-ai/inite-billing-service/commit/33ccec4ad2c7b449b8d585683967d628677dfdac))
* **mcp:** a receipt says unattested for an answer no hash can name ([2f8e5d3](https://github.com/inite-ai/inite-billing-service/commit/2f8e5d3878cf88fd7ba347339f3ee890ea701e16))
* **mcp:** a receipt says unattested for an answer no hash can name ([01719be](https://github.com/inite-ai/inite-billing-service/commit/01719be2895a739f6238748532e5f9fd50aff421))
* **mcp:** a refusal for lack of credits names where a wallet can top up by x402 ([bd0f39e](https://github.com/inite-ai/inite-billing-service/commit/bd0f39e3d52a14232c151885a51558ef9f89f494))
* **mcp:** a refusal for lack of credits names where a wallet can top up by x402 ([4584a6d](https://github.com/inite-ai/inite-billing-service/commit/4584a6ddbff8590244b823fcdf055fc636f05acd))
* **mcp:** a script that pays one real tool call on a running gateway ([3817ab4](https://github.com/inite-ai/inite-billing-service/commit/3817ab43024b56a3c06e01c8cd6d37b346730ace))
* **mcp:** a script that pays one real tool call on a running gateway ([481dc65](https://github.com/inite-ai/inite-billing-service/commit/481dc659cd229c37917edb1ebe00191521e673b3))
* **mcp:** an x402 payment can be bound to its terms by its nonce ([4886ac5](https://github.com/inite-ai/inite-billing-service/commit/4886ac511e6c4dc3380ed482afcac3d8c4023a34))
* **mcp:** an x402 payment can be bound to its terms by its nonce ([275476f](https://github.com/inite-ai/inite-billing-service/commit/275476f4545706b5824dd94ec3559df12d53ba2a))
* **mcp:** credits are held before a gateway call and given back if it fails; a price per tool ([9a993a3](https://github.com/inite-ai/inite-billing-service/commit/9a993a3ba90606ef8c9f893d873203f09cdb2928))
* **mcp:** credits are held before a gateway call and given back if it fails; a price per tool ([e9cac08](https://github.com/inite-ai/inite-billing-service/commit/e9cac082bc64202d8e5d66ccdb28b1445acaa848))
* **mcp:** keep the answer of a paid call and give it again under its key ([4c1b578](https://github.com/inite-ai/inite-billing-service/commit/4c1b57818a73214b476cd36484899dd3eaed4629))
* **mcp:** keep the answer of a paid call and give it again under its key ([0ef88e4](https://github.com/inite-ai/inite-billing-service/commit/0ef88e40a529470db30876b3e73cbe1829810d37))
* **mcp:** pay one tool call of the gateway directly by x402 ([284ace3](https://github.com/inite-ai/inite-billing-service/commit/284ace36b6d5d06279f132722d52dea9db0b5b04))
* **mcp:** pay one tool call of the gateway directly by x402 ([2d2ceee](https://github.com/inite-ai/inite-billing-service/commit/2d2ceeee22e90af7720dceef2546f135479fcdc9))
* **mcp:** prepare a list of credit charges, then commit it all or none ([39b5f66](https://github.com/inite-ai/inite-billing-service/commit/39b5f66bb349bae50d3a8df99dee3ad91c07128f))
* **mcp:** prepare a list of credit charges, then commit it all or none ([7b8690d](https://github.com/inite-ai/inite-billing-service/commit/7b8690d34423a0637b78c64c2b9a6b63a6c16e04))
* **mcp:** quote x402 in Base USDC and report paid lookup coverage ([#362](https://github.com/inite-ai/inite-billing-service/issues/362)) ([5b218d3](https://github.com/inite-ai/inite-billing-service/commit/5b218d354114016e7cb9d1f93fdae5cd93b5dcb2))
* **mcp:** return native paid tool challenges on MCP 2026-07-28 ([935a693](https://github.com/inite-ai/inite-billing-service/commit/935a69386db777f2cc0ebd05fd7d9dc29fd54377))
* **mcp:** return native payment challenges to MCP 2026 clients ([97da64d](https://github.com/inite-ai/inite-billing-service/commit/97da64d58e5fbab1d0d775a1f5125c5dc35417e5))
* **mcp:** state a paid call's terms with a hash, and charge under the terms a caller names ([98391be](https://github.com/inite-ai/inite-billing-service/commit/98391beec386c4a89a5554cbf5e7694a63286185))
* **mcp:** state a paid call's terms with a hash, and charge under the terms a caller names ([94176db](https://github.com/inite-ai/inite-billing-service/commit/94176db2f3972753bc201d43e54043615d7409e2))
* **mcp:** the gateway signs its offers and receipts for calls paid by x402 ([dee3614](https://github.com/inite-ai/inite-billing-service/commit/dee361446d17c6cf34a3f37242a0b6d34b628c06))
* **mcp:** the gateway signs its offers and receipts for calls paid by x402 ([fb071ed](https://github.com/inite-ai/inite-billing-service/commit/fb071edcfec7f9aee648ad6e988516036a5cfdd8)), closes [#346](https://github.com/inite-ai/inite-billing-service/issues/346)
* **mcp:** the gateway speaks paid-calls: a ceiling per call, charged once, with a statement ([b2cc861](https://github.com/inite-ai/inite-billing-service/commit/b2cc8612641126ffce48f31ee8d43a428c5730fd))
* **mcp:** the gateway speaks paid-calls: a ceiling per call, charged once, with a statement ([c6ee3c8](https://github.com/inite-ai/inite-billing-service/commit/c6ee3c854246d756c9827d890081551e22fc2de9))
* **mcp:** the paid call demo can settle on Base for real ([2d8d5a2](https://github.com/inite-ai/inite-billing-service/commit/2d8d5a231b5c3c59fc556b05479ac8ca60129311))
* **mcp:** the paid call demo can settle on Base for real ([77d7872](https://github.com/inite-ai/inite-billing-service/commit/77d7872f7bca7d65f9f42fb52b640d115ae4a319))
* **mcp:** the paid-call demo keeps the call's arguments in its bundle ([8a57295](https://github.com/inite-ai/inite-billing-service/commit/8a57295161bb318d66bcfc8519772ab9c719c1e5))
* **mcp:** the paid-call demo keeps the call's arguments in its bundle ([29d5523](https://github.com/inite-ai/inite-billing-service/commit/29d55236e92a9f6cc6b557658c80b104974b9610))
* **metrics:** GET /metrics counts requests, billing events and webhook jobs; a webhook job carries its request id ([#427](https://github.com/inite-ai/inite-billing-service/issues/427)) ([205c327](https://github.com/inite-ai/inite-billing-service/commit/205c327784b2b1532c7ff4fc169cfb0398ed1e54))
* **rails:** each rail answers what it takes; billing decides how a plan is collected ([f199fb0](https://github.com/inite-ai/inite-billing-service/commit/f199fb029577f4446d0ff77b968e3c8db5c06c4c))
* **renewals:** one pay page for a renewal, four letters in the reader's language ([cca0cea](https://github.com/inite-ai/inite-billing-service/commit/cca0cea25c6fa18d8423f2d1978ce7e8cf227f6d))
* **security-events:** an operator's money actions name what they were about ([#429](https://github.com/inite-ai/inite-billing-service/issues/429)) ([dcf853b](https://github.com/inite-ai/inite-billing-service/commit/dcf853b77943979f4b0ed781bbb822abe5581023))
* **security-events:** an operator's refund, credit adjustment and payout are recorded in the transaction that makes them ([#440](https://github.com/inite-ai/inite-billing-service/issues/440)) ([b43c283](https://github.com/inite-ai/inite-billing-service/commit/b43c283405c29835ba7e4285c5a892d1bd58fe6c))
* **security:** security events table, typed emitter and request ids ([#400](https://github.com/inite-ai/inite-billing-service/issues/400)) ([e9d6394](https://github.com/inite-ai/inite-billing-service/commit/e9d6394f55a36dbbdc2c584faa43e0faaec9fb2f))
* **wallet:** a payment under a key is paid once, and an agent can be held to named payees ([20eed69](https://github.com/inite-ai/inite-billing-service/commit/20eed69c72ce49478b5311893a3a77a9ad481b09))
* **wallet:** a payment under a key is paid once, and an agent can be held to named payees ([44b16db](https://github.com/inite-ai/inite-billing-service/commit/44b16db92848f8ded0fe17d95fbcd05d46e16e7e))
* **wallet:** agent payments are compared with the chain every minute, and a read-only report says where they differ ([#449](https://github.com/inite-ai/inite-billing-service/issues/449)) ([69d6e05](https://github.com/inite-ai/inite-billing-service/commit/69d6e0546125a36ba89bb1d3557227a7f6f5c4ac))
* **wallet:** an agent publishes its payment address, a payer checks it by DID ([08958bf](https://github.com/inite-ai/inite-billing-service/commit/08958bfd822574f08ced33b03a4657e59b2dcc5e))
* **wallet:** an agent publishes its payment address, a payer checks it by DID ([0454436](https://github.com/inite-ai/inite-billing-service/commit/04544368abf2d95d80449b38d860034607df0005))
* **wallet:** an INITE wallet binds a tool payment to the terms it checked ([664a479](https://github.com/inite-ai/inite-billing-service/commit/664a47976b808618f311eaccc2d6c3cc4e86ce9c)), closes [#346](https://github.com/inite-ai/inite-billing-service/issues/346)
* **wallet:** INITE wallets pay a price that is a maximum (x402 upto) ([f2d3863](https://github.com/inite-ai/inite-billing-service/commit/f2d38633fa2e72c05e433526e11321927b54bf1d))
* **wallet:** INITE wallets pay a price that is a maximum (x402 upto) ([72d769b](https://github.com/inite-ai/inite-billing-service/commit/72d769b1743b3ad25f03ac6cf85c5c85f3fa5202))
* **wallet:** reserve a shared user budget before delegated signing ([#365](https://github.com/inite-ai/inite-billing-service/issues/365)) ([a54a317](https://github.com/inite-ai/inite-billing-service/commit/a54a317531ebf36b63ba16df485c7e1ea1140ba3))
* **wallet:** sign the payment for an MCP tool call ([a00d63d](https://github.com/inite-ai/inite-billing-service/commit/a00d63d12af695d30db01000c5b2d3365d32adcc))
* **wallet:** sign the payment for an MCP tool call ([ee5acd3](https://github.com/inite-ai/inite-billing-service/commit/ee5acd30af1f57f57af222dbcc58d02a2666b1d9))
* **wallet:** top-ups started for one wallet address are limited ([#439](https://github.com/inite-ai/inite-billing-service/issues/439)) ([16c8069](https://github.com/inite-ai/inite-billing-service/commit/16c8069d3114b98268263abd008d37d73f3972af))
* **x402:** carry a payer's signed Permit2 approval with an upto payment ([80cf356](https://github.com/inite-ai/inite-billing-service/commit/80cf356b9233816d56f1aa4dea06183c01364fc3))
* **x402:** carry a payer's signed Permit2 approval with an upto payment ([8d95058](https://github.com/inite-ai/inite-billing-service/commit/8d95058ef226ee1b130f54c1be8afdf35c2a9044))


### Bug Fixes

* **access:** the operator items routes declare the operator door ([5a2500e](https://github.com/inite-ai/inite-billing-service/commit/5a2500eed3860e638daee57e5e3666682003694a))
* **access:** the payable prices route declares the operator door ([91f5c85](https://github.com/inite-ai/inite-billing-service/commit/91f5c85dd7292f0f354628f6a7f3362033d861e0))
* **access:** the unapplied payments routes declare the operator door ([fd084ec](https://github.com/inite-ai/inite-billing-service/commit/fd084ecd8e9f0a864923b9b6dfd2649b80c89a54))
* **access:** two routes now enforce their declared policy ([#398](https://github.com/inite-ai/inite-billing-service/issues/398)) ([45ac850](https://github.com/inite-ai/inite-billing-service/commit/45ac8507fc0132c80923fa26b402062d6c88654f))
* **affiliates:** commissions, withdrawals and the minimum withdrawal are computed in decimal, and the minimum is read from its column ([#442](https://github.com/inite-ai/inite-billing-service/issues/442)) ([0ce123c](https://github.com/inite-ai/inite-billing-service/commit/0ce123c8d8f8ba38b7a4503d5cc29b7802bd3699))
* **assistant:** a credit adjustment confirmed in the assistant writes the operator record ([#445](https://github.com/inite-ai/inite-billing-service/issues/445)) ([86a6a77](https://github.com/inite-ai/inite-billing-service/commit/86a6a771b1f509fcd8297b4fbecf7c724d259681))
* **auth:** a demo session is read-only ([#381](https://github.com/inite-ai/inite-billing-service/issues/381)) ([a7a2c75](https://github.com/inite-ai/inite-billing-service/commit/a7a2c75df257baa728a1cbae5a53e211d0dcc8ed))
* **auth:** platform admin comes from the platform claim, not from roles ([9243541](https://github.com/inite-ai/inite-billing-service/commit/924354142eafc880d4c57739ea937f36156a46c2))
* **auth:** platform admin comes from the platform claim, not from roles ([b2b52b8](https://github.com/inite-ai/inite-billing-service/commit/b2b52b82a8e1b9330a3f6bc0ff5ef20f7ca1b1b2))
* **auth:** REST session routes accept only tokens issued for the REST audience ([#395](https://github.com/inite-ai/inite-billing-service/issues/395)) ([910f5fa](https://github.com/inite-ai/inite-billing-service/commit/910f5fa53a7a8aaf8c0b20b2981b1bd0597b4096))
* **auth:** the operator claim is honoured on a person's token only; other subjects on session routes are held by the access-policy mode ([#435](https://github.com/inite-ai/inite-billing-service/issues/435)) ([74eb30d](https://github.com/inite-ai/inite-billing-service/commit/74eb30d468d8089ca3c8464e6d6a4871ed8f041a))
* **catalog:** remove the retired Bloom listing from the storefront ([#455](https://github.com/inite-ai/inite-billing-service/issues/455)) ([c4a3282](https://github.com/inite-ai/inite-billing-service/commit/c4a32822ef8d9323b308909c6f0d0dd3db92028b))
* **checkout:** a wallet whose signature cannot be used sends the transfer itself ([3e47d1b](https://github.com/inite-ai/inite-billing-service/commit/3e47d1b0f26997666e9ba52b735565f5e365d64e))
* **checkout:** a wallet whose signature cannot be used sends the transfer itself ([45cb987](https://github.com/inite-ai/inite-billing-service/commit/45cb9871d3aeecbdd72d10d91eb04059e68e41ae))
* close five money paths found in an outside review ([3c51b42](https://github.com/inite-ai/inite-billing-service/commit/3c51b42f989b7c7708cb4a52b3d227831bc093b3))
* close five money paths found in an outside review ([af85812](https://github.com/inite-ai/inite-billing-service/commit/af858124352668a4aed592fda62b78779cc1dd91))
* **credits:** a hold tells that its period ended by a count, not by the clock ([#407](https://github.com/inite-ai/inite-billing-service/issues/407)) ([5268d8f](https://github.com/inite-ai/inite-billing-service/commit/5268d8f26534784c31e7bbf33437fc6fc75e422b))
* **credits:** a key, an order or a reference stands for one movement of credits ([#402](https://github.com/inite-ai/inite-billing-service/issues/402)) ([ba1e29c](https://github.com/inite-ai/inite-billing-service/commit/ba1e29c7c01e5ef0e6b9789478b4e390fef66492))
* **credits:** a refund takes what is left of its grant after a debit, or with a hold open ([#408](https://github.com/inite-ai/inite-billing-service/issues/408)) ([deeb7fb](https://github.com/inite-ai/inite-billing-service/commit/deeb7fba7da18754e0c820642a655bd3b04f8c09))
* **credits:** an operator's debit burns what was granted, and is refused as a problem ([#401](https://github.com/inite-ai/inite-billing-service/issues/401)) ([d5838ec](https://github.com/inite-ai/inite-billing-service/commit/d5838ecdc884d59d99c68a5a4c5534a00dc59b2c))
* **credits:** POST /v1/credits/consume and /adjust take a service key only ([#421](https://github.com/inite-ai/inite-billing-service/issues/421)) ([26eba7b](https://github.com/inite-ai/inite-billing-service/commit/26eba7b3b57f765e9efb3ba53fd530e25eef909e))
* **credits:** the grant an ended hold's credits expire from is told by period count; two timing-dependent tests made deterministic ([#420](https://github.com/inite-ai/inite-billing-service/issues/420)) ([ff9d34d](https://github.com/inite-ai/inite-billing-service/commit/ff9d34d1e50ecd05fa0eec524d65c3d20ecc8a3b))
* **credits:** the ledger keeps its identities when a hold outlives its period ([#403](https://github.com/inite-ai/inite-billing-service/issues/403)) ([c89f1a1](https://github.com/inite-ai/inite-billing-service/commit/c89f1a1446af8929fa96c89339b0657c78da2864))
* **crypto:** a payment cut short between two writes is finished by the next poll ([#412](https://github.com/inite-ai/inite-billing-service/issues/412)) ([d4da353](https://github.com/inite-ai/inite-billing-service/commit/d4da353137031c38f2db608265f7345a90f1c2a4)), closes [#411](https://github.com/inite-ai/inite-billing-service/issues/411)
* **crypto:** checkout accepts every network the rail offers, a re-seen transfer keeps its admin assignment, unfinished x402 sends are reconciled ([#419](https://github.com/inite-ai/inite-billing-service/issues/419)) ([3bc19d9](https://github.com/inite-ai/inite-billing-service/commit/3bc19d93f988b9388ec328151a99aefdc90c89a0))
* **deploy:** a stop of the API finishes work in flight, and outreach jobs can be queued ([#414](https://github.com/inite-ai/inite-billing-service/issues/414)) ([9580efe](https://github.com/inite-ai/inite-billing-service/commit/9580efed296208c4dab5c659afded61f12e5ae77))
* **deploy:** read the end of the Traefik access log by bytes in the edge check ([#450](https://github.com/inite-ai/inite-billing-service/issues/450)) ([1009d5e](https://github.com/inite-ai/inite-billing-service/commit/1009d5e2e4cc9cb3504ea3d5cde5eae056b94c29))
* **deps:** cross-spawn 7.0.6 -&gt; 7.1.2 (GHSA-ghv9-86vm-4v8m) ([fd264da](https://github.com/inite-ai/inite-billing-service/commit/fd264da63405b360445f0f834e2bda349917c48a))
* **deps:** cross-spawn 7.0.6 -&gt; 7.1.2 (GHSA-ghv9-86vm-4v8m) ([8b28cf5](https://github.com/inite-ai/inite-billing-service/commit/8b28cf54c91fcabd7d296870b70e066d5a3f24ee))
* **deps:** hono, @hono/node-server, terser, body-parser, zod, qs and fast-uri past their advisories ([87755ed](https://github.com/inite-ai/inite-billing-service/commit/87755ed2a3d761ec0097158fabffbb6df8cbe863))
* **deps:** hono, @hono/node-server, terser, body-parser, zod, qs and fast-uri past their advisories ([44379d1](https://github.com/inite-ai/inite-billing-service/commit/44379d1f6f6047c0d6d8c981d319ac9607947464))
* **deps:** js-yaml, glob, minimatch, vitest and katex past their advisories ([134376d](https://github.com/inite-ai/inite-billing-service/commit/134376d12c3d6c61cbbcf99ebbe3810e15ca0144))
* **deps:** js-yaml, glob, minimatch, vitest and katex past their advisories ([4d0ac70](https://github.com/inite-ai/inite-billing-service/commit/4d0ac705277fce42b6076104adce8da0bd48fcbc))
* **deps:** ws 8.23 through an override, for the pong memory-exhaustion advisory ([#320](https://github.com/inite-ai/inite-billing-service/issues/320)) ([df1d325](https://github.com/inite-ai/inite-billing-service/commit/df1d325b544522b6a137e34022268e15679632b9))
* **frontend:** pages read an error's detail, code and status, the old members only as a fallback ([#391](https://github.com/inite-ai/inite-billing-service/issues/391)) ([d1704f7](https://github.com/inite-ai/inite-billing-service/commit/d1704f7518605267b058d25698f5680e0508d858))
* **landing:** keep the privacy link inside the mobile footer ([#456](https://github.com/inite-ai/inite-billing-service/issues/456)) ([d6d1688](https://github.com/inite-ai/inite-billing-service/commit/d6d1688d5ffcf59bd5a0f8fe3040d130727f607f))
* **logs:** the buyer's e-mail is not written to the log, and a test holds log lines to ids ([#422](https://github.com/inite-ai/inite-billing-service/issues/422)) ([2549c75](https://github.com/inite-ai/inite-billing-service/commit/2549c7501330c680a2a3378d3dd70073cd268cab))
* **mcp:** a charged idempotencyKey answers for one call, for a day ([bb5903e](https://github.com/inite-ai/inite-billing-service/commit/bb5903e2fe318e8766741df1523aa94f5981adff))
* **mcp:** a charged idempotencyKey answers for one call, for a day ([19a3ed0](https://github.com/inite-ai/inite-billing-service/commit/19a3ed0667a50013349ea12a29251882cdcae9d5))
* **mcp:** a repeat of a paid call gets its answer after the price changed ([59f15ce](https://github.com/inite-ai/inite-billing-service/commit/59f15ced1f38d16daf09c0863e91e42192d264c7))
* **mcp:** a repeat of a paid call gets its answer after the price changed ([d78a5c4](https://github.com/inite-ai/inite-billing-service/commit/d78a5c491c67da9dfe9464a6f9ee5f087933ea25))
* **mcp:** align discovery with deployed connectors ([#452](https://github.com/inite-ai/inite-billing-service/issues/452)) ([c3b40ae](https://github.com/inite-ai/inite-billing-service/commit/c3b40aeba926c4fb30b52dbe10496a1d968160b3))
* **mcp:** close what a review of paid calls found in the gateway and x402 ([a366aff](https://github.com/inite-ai/inite-billing-service/commit/a366affec89b7a6b641809cabd998403fc73de14))
* **mcp:** close what a review of paid calls found in the gateway and x402 ([f2c5bd5](https://github.com/inite-ai/inite-billing-service/commit/f2c5bd5416b8581fcdbb441ebdd62023104f620e))
* **mcp:** honour an x402 payment that somebody else put on chain ([beabef8](https://github.com/inite-ai/inite-billing-service/commit/beabef86545a3983df18d7e81a95fb753e040499))
* **mcp:** honour an x402 payment that somebody else put on chain ([f477037](https://github.com/inite-ai/inite-billing-service/commit/f47703768d84a53a24eb883133d14af352dc4a12))
* **mcp:** the demo makes its keys file in one step ([9375106](https://github.com/inite-ai/inite-billing-service/commit/9375106bc95c3abc504653a31f328c4228af478a))
* **mcp:** the demo makes its keys file in one step ([6bac190](https://github.com/inite-ai/inite-billing-service/commit/6bac190d2538873585f207e8c346d0469e599878))
* **payments:** an attempt ending does not end the renewal; switching works; late money is kept ([61f8660](https://github.com/inite-ai/inite-billing-service/commit/61f86605e64ca426229e6be3f3831810744acc2c))
* **renewals:** a provider's renewal is booked once, for what it charged and the period it paid for ([9eacc74](https://github.com/inite-ai/inite-billing-service/commit/9eacc74d6957cdbf12d9f086fd0de28184aa331f))
* **security:** the client address comes from the trusted hops, not from a proxy count ([#451](https://github.com/inite-ai/inite-billing-service/issues/451)) ([6457968](https://github.com/inite-ai/inite-billing-service/commit/645796827abb8a9e51463b3f01f427e3b9ffa2bd))
* **security:** the SSRF guard judges IPv6 by value, so ::ffff:7f00:1 is loopback ([e631a67](https://github.com/inite-ai/inite-billing-service/commit/e631a67bb6bed570a3bd18fd254afd3fa07b047d))
* **ui:** fit landing navigation and payment information on phones ([#453](https://github.com/inite-ai/inite-billing-service/issues/453)) ([b2d7349](https://github.com/inite-ai/inite-billing-service/commit/b2d734901af3dd1bd00906f135b95298f1662e05))
* **wallet:** a repeat of an agent payment never shortens the recorded window ([2fcc99c](https://github.com/inite-ai/inite-billing-service/commit/2fcc99c18494bf2e75e6bf4ebb20c673521e23e4))
* **wallet:** a repeat of an agent payment never shortens the recorded window ([81177e5](https://github.com/inite-ai/inite-billing-service/commit/81177e56ea41b1394e5fa1268139b72a338d2652))
* **wallet:** a top-up pays the buyer's own wallet and earns no commission ([#383](https://github.com/inite-ai/inite-billing-service/issues/383)) ([30529f1](https://github.com/inite-ai/inite-billing-service/commit/30529f14586cf9cda2e8cb2db403efbd6f321c04))
* **wallet:** an agent payment's row follows the chain, not this server's clock ([#447](https://github.com/inite-ai/inite-billing-service/issues/447)) ([b09916f](https://github.com/inite-ai/inite-billing-service/commit/b09916f8e90edb2674666494b347b6c394607fa4))
* **wallet:** close what a review found in how INITE wallets pay ([32f82a0](https://github.com/inite-ai/inite-billing-service/commit/32f82a0cbf6de46712dd75c4720f67900061ac56))
* **wallet:** close what a review found in how INITE wallets pay ([ade66f5](https://github.com/inite-ai/inite-billing-service/commit/ade66f5c7314d8ed847fcef1d336b93f8c62552c))
* **wallet:** one operation key is one payment, on pay and for an agent's own wallet ([#448](https://github.com/inite-ai/inite-billing-service/issues/448)) ([bedaad0](https://github.com/inite-ai/inite-billing-service/commit/bedaad0e2974ac48bb37e0c5575ba81699c4f524))
* **webhooks:** a provider event id with a colon can be queued, and one row does not stop the recovery sweep ([#418](https://github.com/inite-ai/inite-billing-service/issues/418)) ([1cbfeca](https://github.com/inite-ai/inite-billing-service/commit/1cbfecac316da91cccbee58a6e4a1ed41a0c9ca6))
* **webhooks:** one registration of the webhooks queue, one retry policy ([#415](https://github.com/inite-ai/inite-billing-service/issues/415)) ([e2358d8](https://github.com/inite-ai/inite-billing-service/commit/e2358d8cb4b5b7efd73a346210b051128f997944))
* **x402:** simulate before the work only where the work comes first ([56551bf](https://github.com/inite-ai/inite-billing-service/commit/56551bfb291dba41ed8252368d873d74f1b9368f))
* **x402:** the relayer does not hold pool connections while it broadcasts ([#417](https://github.com/inite-ai/inite-billing-service/issues/417)) ([89518d4](https://github.com/inite-ai/inite-billing-service/commit/89518d4a1dfaf87d32aad1967623bba8f9ad0b8a))

## [1.5.0](https://github.com/inite-ai/inite-billing-service/compare/inite-billing-service-v1.4.0...inite-billing-service-v1.5.0) (2026-11-27)


### Features

* **catalog:** MCP Security Check team plan for inite.ai, $29/R$145 a month ([#290](https://github.com/inite-ai/inite-billing-service/issues/290)) ([f4a510c](https://github.com/inite-ai/inite-billing-service/commit/f4a510ccdbd993d76bf9ce21ca8c32d2c017d4ca))
* **credits:** a service can list the credit grants billing announced to it, to reconcile its ledger ([#308](https://github.com/inite-ai/inite-billing-service/issues/308)) ([0b83036](https://github.com/inite-ai/inite-billing-service/commit/0b83036d56b48f0cd309dfd10399c6844fd14065))
* **credits:** packs grant their size, purchased credits outlive a period, services hear of grants ([#305](https://github.com/inite-ai/inite-billing-service/issues/305)) ([0d371af](https://github.com/inite-ai/inite-billing-service/commit/0d371af928fde5200a5bb9f3bd23ab5ed8c026d4))
* **invoices:** open-sale invoices, paid by the link or marked paid by hand ([#289](https://github.com/inite-ai/inite-billing-service/issues/289)) ([063d88f](https://github.com/inite-ai/inite-billing-service/commit/063d88fabdc73117393a6d0d549c4870a200ebce))
* **seo:** one company in the graph — the product is a node of INITE, not an Organization ([c1f6bc3](https://github.com/inite-ai/inite-billing-service/commit/c1f6bc336296a98ecb716a0a402104555514ec22))
* **seo:** one company in the graph — the product is a node of INITE, not an Organization ([f8cd6f2](https://github.com/inite-ai/inite-billing-service/commit/f8cd6f2c76190794514c630ad6109ffcff4cb27f))
* **seo:** the Brand carries the product's own logo and profiles ([7f1303f](https://github.com/inite-ai/inite-billing-service/commit/7f1303fc8a33821275ece1c3feedcb507a942b80))
* **service-api:** a service sells a cart of its own prices, signed in with an INITE Auth token ([1ecbc08](https://github.com/inite-ai/inite-billing-service/commit/1ecbc08cba2fab62bd219f0d54a4a6773d4864a9))
* **service-api:** a service sells a cart of its own prices, signed in with an INITE Auth token ([67c53a9](https://github.com/inite-ai/inite-billing-service/commit/67c53a9a8bf5c541b8d2ef95e6d85da6d0686d6c))
* **service-api:** an open product, sold at the amount and title its service names ([bd5dad1](https://github.com/inite-ai/inite-billing-service/commit/bd5dad109a82052d385ccbb12f040aeb4f747988))
* **service-api:** an open product, sold at the amount and title its service names ([99c4354](https://github.com/inite-ai/inite-billing-service/commit/99c4354bdf4e103bb18158494da7d06494575f8f))
* **subscriptions:** a trial names the company it is for, and its renewals keep it ([#306](https://github.com/inite-ai/inite-billing-service/issues/306)) ([9412ed7](https://github.com/inite-ai/inite-billing-service/commit/9412ed7ac2ee80e7b374e7c408728adc36661822))
* **subscriptions:** family plans sold through billing — token lane, renewal by link and wallet, plan change, service portal ([#270](https://github.com/inite-ai/inite-billing-service/issues/270)) ([f346e1b](https://github.com/inite-ai/inite-billing-service/commit/f346e1b55f609d03a6faf67b1e7d549ed43411d7))


### Bug Fixes

* **deploy:** remove only this repo's own images, never host-wide ([7b297b8](https://github.com/inite-ai/inite-billing-service/commit/7b297b87bc59c5d4c14c64280779de6ff655b981))
* **deploy:** remove only this repo's own images, never host-wide ([fcb6511](https://github.com/inite-ai/inite-billing-service/commit/fcb65113dd1bd947ac01f500d8be8e670945f08e))
* **frontend:** move Next.js to 16.4.5, past seven published advisories ([#307](https://github.com/inite-ai/inite-billing-service/issues/307)) ([68b7467](https://github.com/inite-ai/inite-billing-service/commit/68b7467da16c2e1cf57eb854ebe7d3e540ea74ff))
* **mcp-gateway:** forward the client's mcp-* headers to the upstream ([cbf4f16](https://github.com/inite-ai/inite-billing-service/commit/cbf4f16dabc1213e9a339393de07421702748427))
* **mcp-gateway:** forward the client's mcp-* headers to the upstream ([77ad182](https://github.com/inite-ai/inite-billing-service/commit/77ad182209c1eba0e5c7711c66656eedeebe1e7c))
* **mcp-gateway:** relay JSON-RPC, never the upstream's bytes as a page ([8affe3a](https://github.com/inite-ai/inite-billing-service/commit/8affe3a701c0837e3eb32823f770a3ac75222438))
* **mcp-gateway:** serve upstream answers as JSON or SSE only ([8fea671](https://github.com/inite-ai/inite-billing-service/commit/8fea6715d52ae646f5a84e079651f050d07585a9))
* **mcp-gateway:** set the response type with literal headers ([f468d8d](https://github.com/inite-ai/inite-billing-service/commit/f468d8db0ea8f9fb94f23f562fbcd4ffef1afbdc))
* **mcp:** exact audience and billing:account on every token; JWT_AUDIENCE fails closed ([74859cf](https://github.com/inite-ai/inite-billing-service/commit/74859cf624bbef9ba687c686e0dc81d185d9880e))
* **mcp:** exact audience and billing:account on every token; JWT_AUDIENCE fails closed ([c5cd53d](https://github.com/inite-ai/inite-billing-service/commit/c5cd53ddfdee0aa9064495a991db8e5ef1f8f220))
* **mcp:** the billed gateway accepts only tokens issued for it (S5) ([#252](https://github.com/inite-ai/inite-billing-service/issues/252)) ([6f924ae](https://github.com/inite-ai/inite-billing-service/commit/6f924ae0dcc92874d075b41c751235b5713260d5))
* **queues:** BullMQ reads the password, user, db and TLS from REDIS_URL ([#240](https://github.com/inite-ai/inite-billing-service/issues/240)) ([f73f0e6](https://github.com/inite-ai/inite-billing-service/commit/f73f0e647d141b3969223676bca08ff1e3572fab))
* **schema:** sameAs lists only this site's own profiles ([#274](https://github.com/inite-ai/inite-billing-service/issues/274)) ([976b235](https://github.com/inite-ai/inite-billing-service/commit/976b235928079d37677e287b74350a7bf8daf88c))
* **security:** rail credentials sealed at rest; an ambiguous lava.top refund is left for review ([#246](https://github.com/inite-ai/inite-billing-service/issues/246)) ([3ec3c45](https://github.com/inite-ai/inite-billing-service/commit/3ec3c4559330e260d6843ec182f6a99f7a571ca0))
* **service-api:** read the bearer token without a regex (CodeQL js/polynomial-redos) ([319e8af](https://github.com/inite-ai/inite-billing-service/commit/319e8afd398044c535ff07c198933fe9a720a33c))

## [1.4.0](https://github.com/inite-ai/inite-billing-service/compare/inite-billing-service-v1.3.0...inite-billing-service-v1.4.0) (2026-10-16)


### Features

* **adapters:** PIX in reais through Hodle ([#184](https://github.com/inite-ai/inite-billing-service/issues/184)) ([220fc40](https://github.com/inite-ai/inite-billing-service/commit/220fc40bf38917bd3bc29309536942168fd8f22d))
* **auth:** sign in silently when INITE already knows the person ([#172](https://github.com/inite-ai/inite-billing-service/issues/172)) ([ede2598](https://github.com/inite-ai/inite-billing-service/commit/ede25984b885ee7deb0eb65aafaa24a620b41e26))
* **catalog:** products sold per item — one price, the key names the unit ([#220](https://github.com/inite-ai/inite-billing-service/issues/220)) ([160a0ee](https://github.com/inite-ai/inite-billing-service/commit/160a0ee10ccad603f2f7c8a237e7caea564bb5e3))
* **catalog:** public price list in the Ledger look, priced in one currency ([#169](https://github.com/inite-ai/inite-billing-service/issues/169)) ([781f3c1](https://github.com/inite-ai/inite-billing-service/commit/781f3c10de2b7f6ee43fde546824c410c9f9417f))
* **checkout:** the hosted checkout page opens in the buyer's language ([#192](https://github.com/inite-ai/inite-billing-service/issues/192)) ([beb54f3](https://github.com/inite-ai/inite-billing-service/commit/beb54f3e3fdf9db43b3a76a7ed69c5e6aa20e6ff))
* **checkout:** the store's checkout link pays without a billing sign-in ([#202](https://github.com/inite-ai/inite-billing-service/issues/202)) ([a5bcceb](https://github.com/inite-ai/inite-billing-service/commit/a5bccebaf7b17adcfb0d8cc7dc29a36b20fc996b))
* **checkout:** token and network icons for crypto and payment methods ([#167](https://github.com/inite-ai/inite-billing-service/issues/167)) ([1b80157](https://github.com/inite-ai/inite-billing-service/commit/1b80157eea2a353b0f1d8fdd57f72e8826cb0d8a))
* **crypto:** convert prices in any currency into stablecoins ([#161](https://github.com/inite-ai/inite-billing-service/issues/161)) ([6805481](https://github.com/inite-ai/inite-billing-service/commit/68054819d9b4372693d14d625c50d8b52ad53a73))
* **crypto:** make stablecoin payments actually settle ([#160](https://github.com/inite-ai/inite-billing-service/issues/160)) ([50944d5](https://github.com/inite-ai/inite-billing-service/commit/50944d5e1ae91d0b7b37ed489828d6819783643e))
* **crypto:** seven EVM networks from one 0x wallet ([#166](https://github.com/inite-ai/inite-billing-service/issues/166)) ([94cbc04](https://github.com/inite-ai/inite-billing-service/commit/94cbc0480f060a4776a867e598c7bf9205a21431))
* **crypto:** x402 — agents pay checkout sessions with signed USDC on Base ([#207](https://github.com/inite-ai/inite-billing-service/issues/207)) ([70747c9](https://github.com/inite-ai/inite-billing-service/commit/70747c9aedbd5de8c42e685410acbf7288705648))
* **crypto:** x402 relayer key made by billing, set up from the admin — nothing in env ([#210](https://github.com/inite-ai/inite-billing-service/issues/210)) ([012a35b](https://github.com/inite-ai/inite-billing-service/commit/012a35bb28d017a750e5d93dd6807a979225e43f))
* **docker:** release images for linux/arm64 ([#227](https://github.com/inite-ai/inite-billing-service/issues/227)) ([65e356f](https://github.com/inite-ai/inite-billing-service/commit/65e356f89d693e79938975fe4a2ad3403f707679))
* **frontend:** a privacy policy for the hosted service, at /privacy ([#230](https://github.com/inite-ai/inite-billing-service/issues/230)) ([125981f](https://github.com/inite-ai/inite-billing-service/commit/125981fd8e3a5c57808158d7aeda1462a83e25d4))
* **frontend:** Ledger across the cabinet and the admin; cabinet UX fixes ([#170](https://github.com/inite-ai/inite-billing-service/issues/170)) ([c133043](https://github.com/inite-ai/inite-billing-service/commit/c133043b835e51aadf725091f7d48fa6d146a62f))
* **frontend:** sign-in, callback, checkout and unsubscribe in the Ledger look ([#168](https://github.com/inite-ai/inite-billing-service/issues/168)) ([daf1b4b](https://github.com/inite-ai/inite-billing-service/commit/daf1b4bb1de2fa4798b9dd3a6d8c3e4c88e9a787))
* **hodle:** one secret per webhook; accepted Pix contestations refund ([#189](https://github.com/inite-ai/inite-billing-service/issues/189)) ([3204f47](https://github.com/inite-ai/inite-billing-service/commit/3204f4764acbb72b52c1a201ebce4109da84a075))
* **i18n:** the INITE sign-in opens in the checkout's language ([#195](https://github.com/inite-ai/inite-billing-service/issues/195)) ([7fa29c1](https://github.com/inite-ai/inite-billing-service/commit/7fa29c1bc49f8ac226c1081041401f1e8c38a85e))
* **lava:** charge ticked currencies by card, converted to USD ([#190](https://github.com/inite-ai/inite-billing-service/issues/190)) ([c0b2083](https://github.com/inite-ai/inite-billing-service/commit/c0b2083cea715c06aa1356c03306c5b4c6259ddc))
* **lava:** settle without a webhook; pay in a window over the checkout ([#163](https://github.com/inite-ai/inite-billing-service/issues/163)) ([5657a74](https://github.com/inite-ai/inite-billing-service/commit/5657a7400b0a3e1bcd576929d1e11fcd53783a4a))
* **mcp:** a person's client can sign in to billing — OAuth discovery, billing:account, no charging tool ([#225](https://github.com/inite-ai/inite-billing-service/issues/225)) ([255ed3b](https://github.com/inite-ai/inite-billing-service/commit/255ed3ba8f71480f002a6efa20d29af3a5a5b1ad))
* **mcp:** admin view of the gateway, docs for both MCP surfaces ([#159](https://github.com/inite-ai/inite-billing-service/issues/159)) ([952552d](https://github.com/inite-ai/inite-billing-service/commit/952552da1b491e3571bc4819dcfcf2b5d77ddd37))
* **mcp:** bill other people's MCP servers through this one ([#157](https://github.com/inite-ai/inite-billing-service/issues/157)) ([9b53861](https://github.com/inite-ai/inite-billing-service/commit/9b538619b9f8f7f5ffe9f2813fab031d3a805bba))
* **mcp:** speak MCP, over HTTP and over stdio, from one set of tools ([#145](https://github.com/inite-ai/inite-billing-service/issues/145)) ([cc10344](https://github.com/inite-ai/inite-billing-service/commit/cc10344f404e624b46f557404ea368122c8b70d6))
* **orders:** a store that signs its users in itself moves its guest orders to them ([#206](https://github.com/inite-ai/inite-billing-service/issues/206)) ([4449ef1](https://github.com/inite-ai/inite-billing-service/commit/4449ef1f3a1bb1879bfb2c82bf532c447ab7d5cb))
* **orders:** signing in with a confirmed email takes over that email's guest purchases ([#204](https://github.com/inite-ai/inite-billing-service/issues/204)) ([e5fcc1a](https://github.com/inite-ai/inite-billing-service/commit/e5fcc1a770fdd65145c16681bb3e80a8592ade22))
* **promo:** scope a code by product, not only by service ([cb02e13](https://github.com/inite-ai/inite-billing-service/commit/cb02e1357244bef54b4bea74b8060ff28f5bb331))
* **promo:** scope a code by product, not only by service ([f82238d](https://github.com/inite-ai/inite-billing-service/commit/f82238d108a445dd26932121ce96a0478cd6e4fd))
* **wallet:** agents with their own wallet, owned by their key ([#217](https://github.com/inite-ai/inite-billing-service/issues/217)) ([0f84bae](https://github.com/inite-ai/inite-billing-service/commit/0f84bae37d52f4fec9cef7cafa662aa8e72f3a22))
* **wallet:** AI agents pay from the person's wallet, within limits ([#213](https://github.com/inite-ai/inite-billing-service/issues/213)) ([dbec7bf](https://github.com/inite-ai/inite-billing-service/commit/dbec7bf97d9c0925a4a4057de9cfd9707fe3ac4b))
* **wallet:** INITE wallet — a person's USDC on Base under their passkey ([#212](https://github.com/inite-ai/inite-billing-service/issues/212)) ([0ed0c8d](https://github.com/inite-ai/inite-billing-service/commit/0ed0c8dbbc764b48f5d7c6bbb3ac92697f51b024))
* **wallet:** INITE-kept keys for agents, the wallet over MCP for agents on their own, a top-up page and the wallet as a chat card ([#218](https://github.com/inite-ai/inite-billing-service/issues/218)) ([2d78d7c](https://github.com/inite-ai/inite-billing-service/commit/2d78d7ce1883fd4d824418d380ec89d94852d91e))
* **wallet:** sites charge the wallet in one step (pay-from-wallet) ([#215](https://github.com/inite-ai/inite-billing-service/issues/215)) ([99a6e64](https://github.com/inite-ai/inite-billing-service/commit/99a6e64fc15313edabef0a96a84d46bff7c4db81))
* **wallet:** top up an INITE wallet by card, paid out of INITE's treasury ([#223](https://github.com/inite-ai/inite-billing-service/issues/223)) ([25a33ec](https://github.com/inite-ai/inite-billing-service/commit/25a33ec918f2674b580313744cdb153c58d33f6f))


### Bug Fixes

* **auth:** pinning the audience no longer locks MCP clients and agents out ([#229](https://github.com/inite-ai/inite-billing-service/issues/229)) ([0efd641](https://github.com/inite-ai/inite-billing-service/commit/0efd64187418634fef8078166c83bb7ca9cc014d))
* **catalog:** signed-in customers see the catalog inside the cabinet ([#171](https://github.com/inite-ai/inite-billing-service/issues/171)) ([2ea4f91](https://github.com/inite-ai/inite-billing-service/commit/2ea4f91eb8002acbf4bca7dc45ab20927d36c6cf))
* **checkout:** a sign-in finished in another tab returns to the checkout ([#196](https://github.com/inite-ai/inite-billing-service/issues/196)) ([087a447](https://github.com/inite-ai/inite-billing-service/commit/087a44755717ab386a937a9ce72876201d057e66))
* **checkout:** a subscription product's yearly price can be paid once ([#216](https://github.com/inite-ai/inite-billing-service/issues/216)) ([8f3b4c7](https://github.com/inite-ai/inite-billing-service/commit/8f3b4c7f868d2bb37d0271f17b4ce34955182c68))
* **checkout:** DID accounts are not guests; re-sign-in once when the order belongs to another account ([#197](https://github.com/inite-ai/inite-billing-service/issues/197)) ([3981ae7](https://github.com/inite-ai/inite-billing-service/commit/3981ae7566952e7acda9e04dacbf3141698ab75e))
* **checkout:** localized product names, same-shop same-currency offers, currency-aware default rail ([#203](https://github.com/inite-ai/inite-billing-service/issues/203)) ([e7ba081](https://github.com/inite-ai/inite-billing-service/commit/e7ba08169113607f7cb304702ea5b0cf51afed16))
* **checkout:** record payment provider failures when starting a payment ([#193](https://github.com/inite-ai/inite-billing-service/issues/193)) ([fc5834c](https://github.com/inite-ai/inite-billing-service/commit/fc5834c5f21a6ba8753bd396a352378442ebf90e))
* **checkout:** say that rouble card payments need a Russian card ([#165](https://github.com/inite-ai/inite-billing-service/issues/165)) ([05c5249](https://github.com/inite-ai/inite-billing-service/commit/05c524982989562422aa87e26913f730935697d9))
* **checkout:** the link token leaves the address bar after hydration ([#205](https://github.com/inite-ai/inite-billing-service/issues/205)) ([f4777cd](https://github.com/inite-ai/inite-billing-service/commit/f4777cd2791d47f9f8f3ff21f038431c365635c1))
* **deploy:** route /mcp to the backend ([#158](https://github.com/inite-ai/inite-billing-service/issues/158)) ([b048bd7](https://github.com/inite-ai/inite-billing-service/commit/b048bd7f58cfe7a097a2ba9753589b1102b73744))
* **deps:** take multer off the vulnerable range ([2e3f446](https://github.com/inite-ai/inite-billing-service/commit/2e3f446577bd3448db2130949e5df3b068f21ab7))
* **dto:** a customer id is a DID, not a UUID — OAuth users can be granted, adjusted and charged ([#226](https://github.com/inite-ai/inite-billing-service/issues/226)) ([def86ad](https://github.com/inite-ai/inite-billing-service/commit/def86adbba82cf7d21f9a4b881de19c41be86530))
* **frontend:** a lost session signs in back to the page that asked ([#201](https://github.com/inite-ai/inite-billing-service/issues/201)) ([6e2b4de](https://github.com/inite-ai/inite-billing-service/commit/6e2b4dec05cd75254738300e018e69d81692b163))
* **fund:** the top-up page looks like the checkout — wallet as the receipt, ways to fund as options ([#222](https://github.com/inite-ai/inite-billing-service/issues/222)) ([3391080](https://github.com/inite-ai/inite-billing-service/commit/3391080df6ed04ff60a59f36f0e9aeb1afff4834))
* **hodle:** record-only events are not settled; registration test passes unsigned ([#188](https://github.com/inite-ai/inite-billing-service/issues/188)) ([1c57cab](https://github.com/inite-ai/inite-billing-service/commit/1c57cab13c951e9fe6d0030495b7e21eec25e0fe))
* **lava:** make lava.top payments actually complete ([#162](https://github.com/inite-ai/inite-billing-service/issues/162)) ([3c5a231](https://github.com/inite-ai/inite-billing-service/commit/3c5a231534e9d3b2d44f3a8d7b9df2f8f4bb0aa2))
* **lava:** show lava.top's refusal instead of an internal error ([#164](https://github.com/inite-ai/inite-billing-service/issues/164)) ([925af36](https://github.com/inite-ai/inite-billing-service/commit/925af36a317201e9c0461bd4344b57a7bd8b639d))
* **mcp:** tool annotations carry the title the directory lists ([#228](https://github.com/inite-ai/inite-billing-service/issues/228)) ([a23b4cc](https://github.com/inite-ai/inite-billing-service/commit/a23b4ccccb6053361d7ba3c573ca34099a3f8afa))
* **orchestrator:** a one-time order for a priced period expires at its end ([#191](https://github.com/inite-ai/inite-billing-service/issues/191)) ([b2f2254](https://github.com/inite-ai/inite-billing-service/commit/b2f225420dbbf72c80e31b99e6a93e94828c0bd9))
* **recommendations:** cast popularity product ids to uuid ([#199](https://github.com/inite-ai/inite-billing-service/issues/199)) ([9e2547d](https://github.com/inite-ai/inite-billing-service/commit/9e2547d9b672e9d18ecab034bb94854596f076f5))
* **security:** private keys are sealed at rest — relayer and agent wallet keys ([#232](https://github.com/inite-ai/inite-billing-service/issues/232)) ([28ef358](https://github.com/inite-ai/inite-billing-service/commit/28ef35800856635d4b8c39975aa274aee4001aca))
* **treasury:** card top-up payouts exactly once ([#224](https://github.com/inite-ai/inite-billing-service/issues/224)) ([98b959d](https://github.com/inite-ai/inite-billing-service/commit/98b959d04d4e177c741a541fe6f590cd80980b83))

## [1.3.0](https://github.com/inite-ai/inite-billing-service/compare/inite-billing-service-v1.2.0...inite-billing-service-v1.3.0) (2026-08-29)


### Features

* **admin:** make the admin a place to work — sorting, bulk, export, triage ([#127](https://github.com/inite-ai/inite-billing-service/issues/127)) ([d3d9f98](https://github.com/inite-ai/inite-billing-service/commit/d3d9f98e8f83a9915fd037c8eee914a556c66915))


### Bug Fixes

* **admin:** give the UI the states and semantics it was missing ([#125](https://github.com/inite-ai/inite-billing-service/issues/125)) ([91905fb](https://github.com/inite-ai/inite-billing-service/commit/91905fb2af7ccb2900a1ce05c756be92d7bbc196))
* **admin:** UX pass — stop the admin lying, let the operator find records, make destructive actions name their target ([#126](https://github.com/inite-ai/inite-billing-service/issues/126)) ([e713898](https://github.com/inite-ai/inite-billing-service/commit/e713898a7657e0a23d7694ecc01a5c0d8f12e0ff))
* **api:** validate every request body, and stop defaulting to INITE infrastructure ([#123](https://github.com/inite-ai/inite-billing-service/issues/123)) ([983031e](https://github.com/inite-ai/inite-billing-service/commit/983031e2c27c0b74c21c59f791c9af8f67f8ef28))
* **billing:** P1 — affiliate ledger integrity and the last cross-tenant reads ([#131](https://github.com/inite-ai/inite-billing-service/issues/131)) ([2c69750](https://github.com/inite-ai/inite-billing-service/commit/2c69750c0237a9fcfd00fa34e3b4ec061323cbd6))
* **billing:** P1 — lost webhooks, unrouted subscription events, unpinned issuer, cross-service reads ([#130](https://github.com/inite-ai/inite-billing-service/issues/130)) ([ed3f852](https://github.com/inite-ai/inite-billing-service/commit/ed3f852ff6a440a1b771f3813e0bf0996ef71601))
* **billing:** P2 — secrets, unenforced scopes, half-atomic writes, decimal money ([#133](https://github.com/inite-ai/inite-billing-service/issues/133)) ([573729e](https://github.com/inite-ai/inite-billing-service/commit/573729e999e7ff273a8ba1207d4b00bdec4603c6))
* **billing:** three P0 defects in the money path ([#129](https://github.com/inite-ai/inite-billing-service/issues/129)) ([9e79c7c](https://github.com/inite-ai/inite-billing-service/commit/9e79c7cffeeb1432dd7e64c55bdb35b8c3cdfb25))
* **build:** keep the compiled entrypoint at dist/main.js ([#119](https://github.com/inite-ai/inite-billing-service/issues/119)) ([5aea854](https://github.com/inite-ai/inite-billing-service/commit/5aea854f999bd2be817e3a32ecfaf2bfea3c12aa))
* **ci:** publish release image for component-prefixed tags ([#116](https://github.com/inite-ai/inite-billing-service/issues/116)) ([4842eca](https://github.com/inite-ai/inite-billing-service/commit/4842ecae77b8d3b459205c3a19cd8f0203cd40ee))
* **deploy:** pin the self-hosted jobs to the sfo runner ([#128](https://github.com/inite-ai/inite-billing-service/issues/128)) ([3f53241](https://github.com/inite-ai/inite-billing-service/commit/3f532417a423bbff3f60e10fbdad3c0b459200eb))
* **ops:** stop the deploy from guessing what production is running ([#132](https://github.com/inite-ai/inite-billing-service/issues/132)) ([dc7a2c4](https://github.com/inite-ai/inite-billing-service/commit/dc7a2c43e3a3864e453b7817ef22ffff5ace61a8))
* **test:** restore the e2e suite, gate CI on it, and close the gaps it was hiding ([#122](https://github.com/inite-ai/inite-billing-service/issues/122)) ([f1b15f1](https://github.com/inite-ai/inite-billing-service/commit/f1b15f1f7b4f58110fb1e2b66d54bf2f04833147))

## [1.2.0](https://github.com/inite-ai/inite-billing-service/compare/inite-billing-service-v1.1.3...inite-billing-service-v1.2.0) (2026-08-08)


### Features

* **connectors:** canonical rail identity + capability contract + auto-discovery registry ([#72](https://github.com/inite-ai/inite-billing-service/issues/72)) ([b7847f8](https://github.com/inite-ai/inite-billing-service/commit/b7847f8219df6ffd2e81cc6d91a0551097a415e4))
* **frontend:** MDX blog at /blog ([#61](https://github.com/inite-ai/inite-billing-service/issues/61)) ([c787b58](https://github.com/inite-ai/inite-billing-service/commit/c787b58d99753ea7f3ae108c2296caed15a4f3d6))
* **frontend:** MDX docs site at /docs (auth's pattern, Ledger theme) ([#58](https://github.com/inite-ai/inite-billing-service/issues/58)) ([a67f14f](https://github.com/inite-ai/inite-billing-service/commit/a67f14f709ff129c86019877a37c365f14134b56))
* **frontend:** SEO / OpenGraph / AEO / AI-visibility for the landing ([#57](https://github.com/inite-ai/inite-billing-service/issues/57)) ([566e444](https://github.com/inite-ai/inite-billing-service/commit/566e444caa60ba2ce55143cb286256d9ee173549))
* **frontend:** SOTA landing redesign + native RU/EN copy ([#56](https://github.com/inite-ai/inite-billing-service/issues/56)) ([ef1130b](https://github.com/inite-ai/inite-billing-service/commit/ef1130b162a0de1d3863170be3fac7782b18b0c0))


### Bug Fixes

* **admin:** validate promo-code & referral-level bodies with DTOs (P1) ([#102](https://github.com/inite-ai/inite-billing-service/issues/102)) ([8d16f9c](https://github.com/inite-ai/inite-billing-service/commit/8d16f9cc03475d40ae09179d8bb76ff36868eade))
* **affiliates:** reconcile payouts to prevent double-pay and lost balances ([#70](https://github.com/inite-ai/inite-billing-service/issues/70)) ([408a2d9](https://github.com/inite-ai/inite-billing-service/commit/408a2d91daf6f53442a77c73469e0c3813100830))
* AI-first landing rewrite + correct stale docs ([#53](https://github.com/inite-ai/inite-billing-service/issues/53)) ([88ab085](https://github.com/inite-ai/inite-billing-service/commit/88ab085a107cca5de4d57f37b189c146f08b2b4b))
* **apple-iap:** verify App Store notification JWS (CRITICAL — was presence-check only) ([#92](https://github.com/inite-ai/inite-billing-service/issues/92)) ([e0bcac7](https://github.com/inite-ai/inite-billing-service/commit/e0bcac731e5b2e400e3f51f5e10c2a2bd59e77d4))
* **auth:** pin JWT issuer and audience, opt-in (P2) ([#105](https://github.com/inite-ai/inite-billing-service/issues/105)) ([475ba51](https://github.com/inite-ai/inite-billing-service/commit/475ba51700d48462d3f679336bec7aa0d7a7b188))
* **billing:** wire refunds & cancellations to the provider (was DB-only) ([#73](https://github.com/inite-ai/inite-billing-service/issues/73)) ([5654e16](https://github.com/inite-ai/inite-billing-service/commit/5654e1667d92acadafc3be6a92a243758675785b))
* **checkout:** back idempotency with Redis (survives restart / multi-instance) ([#77](https://github.com/inite-ai/inite-billing-service/issues/77)) ([1650c17](https://github.com/inite-ai/inite-billing-service/commit/1650c17de6c548187df33345e9c920f8e1f04595))
* **checkout:** enforce one live payment intent per order at the DB level ([#91](https://github.com/inite-ai/inite-billing-service/issues/91)) ([f8ad686](https://github.com/inite-ai/inite-billing-service/commit/f8ad686f5ce4bbec70ee95daa9332f8f430775fc))
* **checkout:** reuse a live payment intent instead of double-charging ([#75](https://github.com/inite-ai/inite-billing-service/issues/75)) ([6cde841](https://github.com/inite-ai/inite-billing-service/commit/6cde8417ac979917d425567c355d4eceb8ac56d5))
* **credits:** grant/reset/refund inside the payment transaction ([#71](https://github.com/inite-ai/inite-billing-service/issues/71)) ([6a19b4c](https://github.com/inite-ai/inite-billing-service/commit/6a19b4ce602dfcb1dff5ac497db0cb8b5cbdb0b4))
* **credits:** row-lock the flat consume path (double-spend guard) ([#93](https://github.com/inite-ai/inite-billing-service/issues/93)) ([951affb](https://github.com/inite-ai/inite-billing-service/commit/951affb7138a87a297b72fabd74d471b97b58b5c))
* **credits:** scope service-to-service consume/adjust to the caller's own service (IDOR) ([#94](https://github.com/inite-ai/inite-billing-service/issues/94)) ([f91fa67](https://github.com/inite-ai/inite-billing-service/commit/f91fa672d37a8e258d435d76ea6ed64b7ecc8a59))
* **crypto:** resolve the invoice and validate the transfer before settling (HIGH) ([#96](https://github.com/inite-ai/inite-billing-service/issues/96)) ([856a623](https://github.com/inite-ai/inite-billing-service/commit/856a6236a08eed00a879401b89cbc625d02b6d49))
* **docker:** copy next.config.mjs (renamed from .js for MDX ESM config) ([#60](https://github.com/inite-ai/inite-billing-service/issues/60)) ([3e4eb9b](https://github.com/inite-ai/inite-billing-service/commit/3e4eb9b437a731712d7d72e3ab3a1b37af2022ef))
* **entitlements:** scope service-to-service reads to the caller's service (IDOR) ([#90](https://github.com/inite-ai/inite-billing-service/issues/90)) ([0c51cd1](https://github.com/inite-ai/inite-billing-service/commit/0c51cd1b96e88363e9bf9ffd9614f0cb0fee49c8))
* **frontend:** point landing docs links to /docs, add /blog links ([#63](https://github.com/inite-ai/inite-billing-service/issues/63)) ([ce59847](https://github.com/inite-ai/inite-billing-service/commit/ce59847d9d5f1ebfe0ac6d96df41ba3a0667dd67))
* **google-play:** verify one-time products instead of failing open to paid (HIGH) ([#95](https://github.com/inite-ai/inite-billing-service/issues/95)) ([6775c08](https://github.com/inite-ai/inite-billing-service/commit/6775c08663a20fab805b95393998523a571e2757))
* **orchestrator:** make webhook-driven renewals idempotent (P1) ([#101](https://github.com/inite-ai/inite-billing-service/issues/101)) ([22c3b58](https://github.com/inite-ai/inite-billing-service/commit/22c3b587c0003128b66464fc9b2c3367d0be8e1a))
* **outbox:** add producer so billing.* events are actually delivered ([#66](https://github.com/inite-ai/inite-billing-service/issues/66)) ([d328c87](https://github.com/inite-ai/inite-billing-service/commit/d328c87bb6bc4b6d40140649a48b4aec58ccb80e))
* **outbox:** sign deliveries (HMAC) + harden SSRF guard (P1) ([#100](https://github.com/inite-ai/inite-billing-service/issues/100)) ([7739a15](https://github.com/inite-ai/inite-billing-service/commit/7739a15d4c63e5d3937871948a3b53e7cf8572a9))
* **outreach:** derive test-email CTA from FRONTEND_URL (was hardcoded) ([#111](https://github.com/inite-ai/inite-billing-service/issues/111)) ([94c0c68](https://github.com/inite-ai/inite-billing-service/commit/94c0c6815424794a6e8cb5aa6f0818b7b7e91ffd))
* **schedulers:** distributed lock around cron sweeps (P2) ([#108](https://github.com/inite-ai/inite-billing-service/issues/108)) ([9a4f2c3](https://github.com/inite-ai/inite-billing-service/commit/9a4f2c369e01d7eb137dc970b484a4455866f6b4))
* **subscriptions:** compute period end in UTC with month-end clamp ([#103](https://github.com/inite-ai/inite-billing-service/issues/103)) ([a0c9566](https://github.com/inite-ai/inite-billing-service/commit/a0c9566ab7313b33bdf7f989251af7b316f5ab0c))
* **subscriptions:** resolve Apple/Google subscription linkage (renewals/cancels) ([#69](https://github.com/inite-ai/inite-billing-service/issues/69)) ([e13aae4](https://github.com/inite-ai/inite-billing-service/commit/e13aae45b8c880c088d4db74f537a21a756fe221))
* **webhooks:** fail closed when a provider's verification secret is unconfigured ([#68](https://github.com/inite-ai/inite-billing-service/issues/68)) ([963a01d](https://github.com/inite-ai/inite-billing-service/commit/963a01dc9cb2c6c8b4511040aa7b40e7317fb958))
* **webhooks:** reconcile paid amount in normalized units (P1 — was a no-op) ([#99](https://github.com/inite-ai/inite-billing-service/issues/99)) ([ff1aa47](https://github.com/inite-ai/inite-billing-service/commit/ff1aa47c16174879de7701270ad94314e031517c))
* **webhooks:** verify signatures over raw request bytes, not re-serialized JSON ([#67](https://github.com/inite-ai/inite-billing-service/issues/67)) ([b912f73](https://github.com/inite-ai/inite-billing-service/commit/b912f73c103b440eaaa23d7f483093f63af93373))


### Performance Improvements

* **affiliates:** qualification out of the fulfilment tx + cycle-safe downline (P2) ([#106](https://github.com/inite-ai/inite-billing-service/issues/106)) ([d27bbcc](https://github.com/inite-ai/inite-billing-service/commit/d27bbcccd81ffda44aaf02cf346589778ac350f6))
* **funnel:** bound abandoned-checkout sweep, drop N+1 (P2) ([#107](https://github.com/inite-ai/inite-billing-service/issues/107)) ([e0d0434](https://github.com/inite-ai/inite-billing-service/commit/e0d0434fea65da1ab5b8e66e1fa12e37e116ac2c))

## [1.1.3](https://github.com/inite-ai/inite-billing-service/compare/inite-billing-service-v1.1.2...inite-billing-service-v1.1.3) (2026-07-19)


### Bug Fixes

* **security:** resolve code-scanning alerts (open-redirect, unused vars, RNG) ([#40](https://github.com/inite-ai/inite-billing-service/issues/40)) ([59b0af1](https://github.com/inite-ai/inite-billing-service/commit/59b0af12927328f742f4af850e31f7e7bd0a23b9))

## [1.1.2](https://github.com/inite-ai/inite-billing-service/compare/inite-billing-service-v1.1.1...inite-billing-service-v1.1.2) (2026-07-18)


### Bug Fixes

* **ci:** don't tag :latest from release-image (it rolled prod backwards) ([#37](https://github.com/inite-ai/inite-billing-service/issues/37)) ([9580f27](https://github.com/inite-ai/inite-billing-service/commit/9580f27966e67438e7de40b97f1375c4850ee503))
* **prisma:** stop gitignoring migrations so the image can migrate prod ([#35](https://github.com/inite-ai/inite-billing-service/issues/35)) ([bddcbf5](https://github.com/inite-ai/inite-billing-service/commit/bddcbf5cbddc77fec2fdbda02320e123df72f74d))

## [1.1.1](https://github.com/inite-ai/inite-billing-service/compare/inite-billing-service-v1.1.0...inite-billing-service-v1.1.1) (2026-07-18)


### Bug Fixes

* **deps:** resolve security advisories via npm audit fix (lockfiles) ([#27](https://github.com/inite-ai/inite-billing-service/issues/27)) ([f517c2f](https://github.com/inite-ai/inite-billing-service/commit/f517c2f9269500f202b4530b399b73b6a7c8ff24))
* **deps:** upgrade NestJS 10→11 + anthropic-sdk 0.112 (security) ([#33](https://github.com/inite-ai/inite-billing-service/issues/33)) ([33b8fb8](https://github.com/inite-ai/inite-billing-service/commit/33b8fb8688b76d6f28a9d0c5016e0bbb92dec276))

## [1.1.0](https://github.com/inite-ai/inite-billing-service/compare/inite-billing-service-v1.0.0...inite-billing-service-v1.1.0) (2026-07-18)


### Features

* AI-first buildout, org-standard repo hygiene and docs ([#2](https://github.com/inite-ai/inite-billing-service/issues/2)) ([fd94a1f](https://github.com/inite-ai/inite-billing-service/commit/fd94a1ffd95bf41fe8fbadae57e002d7fd838d9d))


### Bug Fixes

* remove API_DOMAIN, backend is on same domain via path prefix ([4d8a6b3](https://github.com/inite-ai/inite-billing-service/commit/4d8a6b339f3708d8e6102d40dbcdc380c2236a0c))

## Changelog

All notable changes to this project are documented here. Format
follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/);
versioning follows [SemVer](https://semver.org/). Entries are generated
by [release-please](https://github.com/googleapis/release-please) from
Conventional Commit messages.

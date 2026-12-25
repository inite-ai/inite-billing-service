jest.mock('node:dns/promises', () => ({
  lookup: jest.fn(async () => [{ address: '93.184.216.34' }]),
}));

import { createECDH } from 'node:crypto';
import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import * as request from 'supertest';
import * as jwt from 'jsonwebtoken';
import { getAddress, parseSignature, verifyTypedData } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { ApiKeyStamper } from '@turnkey/api-key-stamper';
import { TestAppModule } from './test-app.module';
import { PrismaService } from '../src/common/services/prisma.service';
import { cleanupTestData } from './helpers/cleanup.helper';
import { SelfAgentWalletService } from '../src/wallet/self-agent-wallet.service';
import { agentWalletResource } from '../src/wallet/self-agent.guard';
import { ConfigService } from '@nestjs/config';
import {
  decodePayment,
  encodeHeader,
  paymentRequired,
  typedData,
} from '../src/adapters/crypto/x402/protocol';

/**
 * An AI agent with its own INITE identity (registered with its own key, no
 * person behind it) opens its own wallet, owned by that key, and pays an x402
 * seller: billing prepares the Turnkey request, the agent stamps it with its
 * key, billing submits and pays. Turnkey, Auth's DID document, the seller and
 * the chain are faked; the stamp is a real ApiKeyStamper stamp.
 */
describe('Agent with its own identity and wallet E2E', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const realFetch = global.fetch;

  const AGENT_ID = 'dcr_0123456789abcdef0123456789abcdef';
  const AGENT = `did:web:auth-api.inite.ai:agents:${AGENT_ID}`;
  // An agent that registered with a client secret: no key in its DID document.
  const SECRET_ID = 'dcr_ffffffffffffffffffffffffffffffff';
  const SECRET_AGENT = `did:web:auth-api.inite.ai:agents:${SECRET_ID}`;
  const managedChain = privateKeyToAccount(generatePrivateKey());
  let managedRootKey = '';
  let RESOURCE = '';
  const SHOP = getAddress('0x5555555555555555555555555555555555555555');
  const onchain = privateKeyToAccount(generatePrivateKey());

  // The agent's own P-256 key: in its DID document, and the wallet's owner.
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const agentKey = {
    publicKey: ecdh.getPublicKey('hex', 'compressed'),
    privateKey: ecdh.getPrivateKey('hex').padStart(64, '0'),
  };
  const raw = ecdh.getPublicKey();
  const jwk = {
    kty: 'EC',
    crv: 'P-256',
    x: raw.subarray(1, 33).toString('base64url'),
    y: raw.subarray(33, 65).toString('base64url'),
    kid: 'agent-key',
  };

  const state = {
    turnkey: [] as { path: string; body: any; headers: Record<string, string> }[],
    balance: 10_000_000n,
  };

  const token = (claims: Record<string, unknown> = {}) =>
    `Bearer ${jwt.sign(
      { sub: AGENT, aud: RESOURCE, client_id: AGENT_ID, ...claims },
      'test-jwt-secret',
      {
        algorithm: 'HS256',
        expiresIn: 300,
      },
    )}`;
  const http = () => request(app.getHttpServer());
  const stamp = async (body: string, key = agentKey) =>
    (
      await new ApiKeyStamper({ apiPublicKey: key.publicKey, apiPrivateKey: key.privateKey }).stamp(
        body,
      )
    ).stampHeaderValue;
  const reply = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json', ...headers },
    });

  beforeAll(async () => {
    (global as any).fetch = jest.fn(async (input: string | URL, init?: any) => {
      const url = new URL(String(input));
      const headers = Object.fromEntries(
        Object.entries(init?.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]),
      );
      if (url.host === 'auth-api.inite.ai' && url.pathname === `/agents/${SECRET_ID}/did.json`) {
        return reply(200, { id: SECRET_AGENT, verificationMethod: [] });
      }
      if (url.host === 'auth-api.inite.ai' && url.pathname === `/agents/${AGENT_ID}/did.json`) {
        return reply(200, {
          id: AGENT,
          verificationMethod: [
            { id: `${AGENT}#agent-key`, type: 'JsonWebKey2020', publicKeyJwk: jwk },
          ],
        });
      }
      if (url.host === 'api.turnkey.com') {
        const body = JSON.parse(init.body);
        state.turnkey.push({ path: url.pathname, body, headers });
        const done = (result: unknown) =>
          reply(200, { activity: { status: 'ACTIVITY_STATUS_COMPLETED', result } });
        if (url.pathname.endsWith('/create_sub_organization')) {
          const root = body.parameters.rootUsers[0].apiKeys[0]?.publicKey;
          if (root && root !== agentKey.publicKey) {
            managedRootKey = root;
            return done({
              createSubOrganizationResultV8: {
                subOrganizationId: 'managed-sub',
                wallet: { walletId: 'w2', addresses: [managedChain.address] },
              },
            });
          }
          return done({
            createSubOrganizationResultV8: {
              subOrganizationId: 'agent-sub',
              wallet: { walletId: 'w', addresses: [onchain.address] },
            },
          });
        }
        if (url.pathname.endsWith('/sign_raw_payload')) {
          // Only the agent's key, stamping the exact body, in its own sub-organization.
          const stamped = JSON.parse(
            Buffer.from(headers['x-stamp'] ?? '', 'base64url').toString() || '{}',
          );
          const owner =
            body.organizationId === 'agent-sub'
              ? { key: agentKey.publicKey, account: onchain }
              : body.organizationId === 'managed-sub'
                ? { key: managedRootKey, account: managedChain }
                : null;
          if (!owner || stamped.publicKey !== owner.key) {
            return reply(403, { message: 'denied' });
          }
          const sig = parseSignature(
            await owner.account.signTypedData(JSON.parse(body.parameters.payload)),
          );
          return done({
            signRawPayloadResult: {
              r: sig.r.slice(2),
              s: sig.s.slice(2),
              v: sig.yParity ? '01' : '00',
            },
          });
        }
      }
      if (url.host === 'shop.example') {
        if (url.pathname === '/free') return reply(200, { article: 'free' });
        const paid = headers['payment-signature'];
        if (!paid) {
          const terms = paymentRequired(
            {
              amountRaw: '1500000',
              receiverAddress: SHOP,
              expiresAt: new Date(Date.now() + 600_000),
            },
            { url: url.toString(), description: 'A book' },
          );
          return reply(402, { error: 'pay' }, { 'payment-required': encodeHeader(terms) });
        }
        const payment = decodePayment({ 'payment-signature': paid })!;
        const valid = await verifyTypedData({
          address: payment.authorization.from,
          signature: payment.signature,
          ...typedData(payment.authorization),
        });
        if (!valid || payment.authorization.to !== SHOP)
          return reply(402, { error: 'bad signature' });
        return reply(
          200,
          { book: 'yours' },
          {
            'payment-response': encodeHeader({
              success: true,
              transaction: `0x${'cd'.repeat(32)}`,
            }),
          },
        );
      }
      return reply(404, {});
    });

    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [TestAppModule],
    }).compile();
    app = moduleFixture.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    await app.init();
    prisma = app.get(PrismaService);
    RESOURCE = agentWalletResource(app.get(ConfigService));
    await cleanupTestData(prisma);
    await prisma.paymentProvider.deleteMany({});
    await prisma.paymentProvider.create({
      data: {
        code: 'CRYPTO',
        name: 'Crypto',
        isActive: true,
        config: { x402: { organizationId: 'org-test' } },
      } as any,
    });
    const keys = await import('../src/adapters/crypto/x402/relayer-key');
    await new keys.RelayerKeys(prisma).rotate();
    jest
      .spyOn(app.get(SelfAgentWalletService), 'balance')
      .mockImplementation(async () => state.balance);
  });

  afterAll(async () => {
    (global as any).fetch = realFetch;
    await cleanupTestData(prisma);
    await prisma.paymentProvider.deleteMany({});
    await app.close();
    await prisma.$disconnect();
  });

  it('lets in only an agent with its own identity, with a token for this API', async () => {
    await http()
      .get('/v1/agent-wallet')
      .set('Authorization', token({ aud: 'https://other.example' }))
      .expect(401);
    await http()
      .get('/v1/agent-wallet')
      .set('Authorization', token({ sub: 'did:key:z6MkPerson' }))
      .expect(403);
    await http()
      .get('/v1/agent-wallet')
      .set('Authorization', token({ act: { sub: 'did:web:x', client_id: 'c' } }))
      .expect(403);
    const none = await http().get('/v1/agent-wallet').set('Authorization', token()).expect(200);
    expect(none.body.wallet).toBeNull();
  });

  it('opens a wallet whose only owner is the agent’s key from its DID document', async () => {
    const res = await http().post('/v1/agent-wallet').set('Authorization', token()).expect(201);
    expect(res.body.wallet).toMatchObject({
      address: onchain.address,
      ownerKey: agentKey.publicKey,
    });
    expect(res.body.fund).toContain(onchain.address);
    const create = state.turnkey.find((c) => c.path.endsWith('/create_sub_organization'))!;
    expect(create.body.parameters.rootUsers).toEqual([
      {
        userName: 'Agent',
        apiKeys: [
          {
            apiKeyName: 'Agent key',
            publicKey: agentKey.publicKey,
            curveType: 'API_KEY_CURVE_P256',
          },
        ],
        oauthProviders: [],
        authenticators: [],
      },
    ]);
    // Asking again gives the same wallet.
    await http().post('/v1/agent-wallet').set('Authorization', token()).expect(201);
    expect(state.turnkey.filter((c) => c.path.endsWith('/create_sub_organization'))).toHaveLength(
      1,
    );
  });

  it('publishes the address under the DID only once the agent says so', async () => {
    const lookup = (did: string) => `/v1/agent-payment-addresses?did=${encodeURIComponent(did)}`;
    const publish = (published: boolean) =>
      http().put('/v1/agent-wallet/published').set('Authorization', token()).send({ published });

    // A wallet exists, and nobody can look it up by the DID yet.
    await http().get(lookup(AGENT)).expect(404);

    const on = await publish(true).expect(200);
    expect(on.body.addresses).toEqual([
      expect.objectContaining({ network: 'eip155:8453', address: onchain.address }),
    ]);
    const found = await http().get(lookup(AGENT)).expect(200);
    expect(found.body).toMatchObject({
      did: AGENT,
      addresses: [{ network: 'eip155:8453', address: onchain.address }],
    });
    const own = await http().get('/v1/agent-wallet').set('Authorization', token()).expect(200);
    expect(own.body.wallet.published).toBe(true);

    // No wallet, another issuer's DID, no DID: the same answer as "not published".
    await http().get(lookup(SECRET_AGENT)).expect(404);
    await http()
      .get(lookup(`did:web:evil.example:agents:${AGENT_ID}`))
      .expect(404);
    await http().get('/v1/agent-payment-addresses').expect(404);
    // Publishing is the agent's own call.
    await http().put('/v1/agent-wallet/published').send({ published: true }).expect(401);

    await publish(false).expect(200);
    await http().get(lookup(AGENT)).expect(404);
  });

  it('passes a seller that does not ask for payment straight through', async () => {
    const res = await http()
      .post('/v1/agent-wallet/payments')
      .set('Authorization', token())
      .send({ operationKey: crypto.randomUUID(), url: 'https://shop.example/free', maxAmount: '1' })
      .expect(201);
    expect(res.body).toMatchObject({ payment: null, response: { status: 200 } });
  });

  it('refuses more than maxAmount', async () => {
    await http()
      .post('/v1/agent-wallet/payments')
      .set('Authorization', token())
      .send({ operationKey: crypto.randomUUID(), url: 'https://shop.example/book', maxAmount: '1' })
      .expect(400);
  });

  it('pays the seller with the request the agent stamped with its key', async () => {
    const prepared = (
      await http()
        .post('/v1/agent-wallet/payments')
        .set('Authorization', token())
        .send({
          operationKey: crypto.randomUUID(),
          url: 'https://shop.example/book',
          maxAmount: '2',
        })
        .expect(201)
    ).body.payment;
    expect(prepared).toMatchObject({ amount: '1.5', payTo: SHOP, status: 'prepared' });

    // Somebody else's key: refused before Turnkey is asked.
    const other = createECDH('prime256v1');
    other.generateKeys();
    await http()
      .post(`/v1/agent-wallet/payments/${prepared.id}/confirm`)
      .set('Authorization', token())
      .send({
        stamp: await stamp(prepared.request, {
          publicKey: other.getPublicKey('hex', 'compressed'),
          privateKey: other.getPrivateKey('hex').padStart(64, '0'),
        }),
      })
      .expect(400);

    const paid = await http()
      .post(`/v1/agent-wallet/payments/${prepared.id}/confirm`)
      .set('Authorization', token())
      .send({ stamp: await stamp(prepared.request) })
      .expect(201);
    expect(paid.body.payment).toMatchObject({
      status: 'paid',
      httpStatus: 200,
      transaction: `0x${'cd'.repeat(32)}`,
    });
    expect(JSON.parse(paid.body.response.body)).toEqual({ book: 'yours' });

    // Billing submitted exactly the body it prepared, under the agent's stamp.
    const sign = state.turnkey.filter((c) => c.path.endsWith('/sign_raw_payload')).pop()!;
    expect(JSON.stringify(sign.body)).toBe(prepared.request);
    await http()
      .post(`/v1/agent-wallet/payments/${prepared.id}/confirm`)
      .set('Authorization', token())
      .send({ stamp: await stamp(prepared.request) })
      .expect(409);

    const overview = await http().get('/v1/agent-wallet').set('Authorization', token()).expect(200);
    expect(overview.body.payments[0]).toMatchObject({ amount: '1.5', status: 'paid' });
  });

  it('is never charged by a site: pay-from-wallet answers 404 and the agent pays x402 itself', async () => {
    const service = await prisma.service.create({
      data: { code: 'agentshop', name: 'Agent shop', apiKey: 'agentshop-key-0123456789' },
    });
    const product = await prisma.product.create({
      data: {
        code: 'agentbook',
        name: 'A book',
        moduleScope: 'agentshop',
        type: 'one_time',
        isActive: true,
        serviceId: service.id,
      },
    });
    await prisma.price.create({
      data: {
        productId: product.id,
        code: 'agentbook-usd',
        currency: 'USD',
        amount: 4,
        isActive: true,
      },
    });
    const session = await http()
      .post('/v1/checkout/sessions')
      .set('x-api-key', 'agentshop-key-0123456789')
      .send({ priceCode: 'agentbook-usd', mode: 'PAYMENT', userId: AGENT });
    expect(session.status).toBe(201);
    await http()
      .post(`/v1/checkout/sessions/${session.body.sessionId}/pay-from-wallet`)
      .set('x-api-key', 'agentshop-key-0123456789')
      .send({ userId: AGENT })
      .expect(404);
    await prisma.service.deleteMany({ where: { code: 'agentshop' } });
  });

  it('keeps the key for an agent without one: opening and paying are one call each', async () => {
    const asSecret = (claims: Record<string, unknown> = {}) =>
      token({ sub: SECRET_AGENT, client_id: SECRET_ID, ...claims });
    await http()
      .post('/v1/agent-wallet')
      .set('Authorization', asSecret())
      .send({ custody: 'own' })
      .expect(400);
    const opened = await http().post('/v1/agent-wallet').set('Authorization', asSecret()).send({});
    expect(opened.status).toBe(201);
    expect(opened.body.wallet).toMatchObject({ address: managedChain.address, custody: 'inite' });
    expect(opened.body.fundUrl).toMatch(new RegExp(`/fund/${managedChain.address}$`));
    // The private half never leaves billing.
    expect(JSON.stringify(opened.body)).not.toMatch(/"ownerPrivateKey"/);
    // And it is kept sealed: the row holds nothing that can stamp.
    const kept = await prisma.wallet.findFirstOrThrow({ where: { ownerDid: SECRET_AGENT } });
    expect(kept.ownerPrivateKey).toMatch(/^sealed:v1:/);

    const paid = await http()
      .post('/v1/agent-wallet/payments')
      .set('Authorization', asSecret())
      .send({ operationKey: crypto.randomUUID(), url: 'https://shop.example/book', maxAmount: '2' })
      .expect(201);
    expect(paid.body.payment).toMatchObject({ status: 'paid', amount: '1.5', httpStatus: 200 });
    expect(JSON.parse(paid.body.response.body)).toEqual({ book: 'yours' });
  });

  it('speaks MCP to an agent on its own: tools with every hint, the wallet card, its wallet', async () => {
    const { walletResource } = await import('../src/wallet/agent-token.guard');
    const aud = walletResource(app.get(ConfigService));
    const mcp = (body: object) =>
      http()
        .post('/mcp/wallet')
        .set('Authorization', token({ aud }))
        .set('Accept', 'application/json, text/event-stream')
        .send(body);
    const parse = (res: request.Response) =>
      JSON.parse(
        String(res.text)
          .split('\n')
          .find((l) => l.startsWith('data: '))!
          .slice(6),
      );
    const init = {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 't', version: '1' },
      },
    };
    expect((await mcp(init)).status).toBe(200);

    const list = parse(await mcp({ jsonrpc: '2.0', id: 2, method: 'tools/list' }));
    const names = list.result.tools.map((t: any) => t.name);
    expect(names).toEqual(['wallet', 'pay', 'pay_confirm', 'withdraw']);
    for (const t of list.result.tools) {
      expect(t.title).toBeTruthy();
      expect(Object.keys(t.annotations).sort()).toEqual([
        'destructiveHint',
        'idempotentHint',
        'openWorldHint',
        'readOnlyHint',
        'title',
      ]);
    }
    const walletTool = list.result.tools.find((t: any) => t.name === 'wallet');
    expect(walletTool._meta).toMatchObject({
      ui: { resourceUri: 'ui://inite-wallet/wallet-v1.html' },
      'openai/outputTemplate': 'ui://inite-wallet/wallet-v1.html',
    });

    const card = parse(
      await mcp({
        jsonrpc: '2.0',
        id: 3,
        method: 'resources/read',
        params: { uri: 'ui://inite-wallet/wallet-v1.html' },
      }),
    );
    expect(card.result.contents[0].mimeType).toBe('text/html;profile=mcp-app');
    expect(card.result.contents[0].text).toContain('ui/notifications/tool-result');

    const called = parse(
      await mcp({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'wallet', arguments: {} },
      }),
    );
    expect(called.result.structuredContent).toMatchObject({
      address: onchain.address,
      custody: 'own',
    });
    expect(called.result.structuredContent.qrSvg).toContain('<svg');
    expect(called.result.content[0].text).not.toContain('<svg');
  });

  it('lets anyone with the link see the wallet and fund it, never take from it', async () => {
    const shown = await http().get(`/v1/public/fund/${onchain.address}`).expect(200);
    expect(shown.body).toMatchObject({ address: onchain.address, owner: 'agent', asset: 'USDC' });
    await http().get('/v1/public/fund/0x000000000000000000000000000000000000dEaD').expect(404);
    await http().get('/v1/public/fund/nonsense').expect(404);
  });
});

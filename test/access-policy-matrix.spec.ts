import {
  Machine,
  Operator,
  Public,
  Session,
  Token,
  describePolicy,
  type AccessPolicy,
} from '../src/common/access-policy';
import { evaluate } from '../src/access/evaluate';
import { audienceKind, audienceMap, principalLabel, principalOf } from '../src/access/principal';
import { groupOf } from '../src/access/access-routes';
import { AppModule } from '../src/app.module';
import { routesOf } from './support/route-inventory';
import { AUDIENCES, BASE, REQUESTS, REQUEST_KINDS, principal } from './support/access-principals';

/**
 * Every kind of caller against every kind of policy. A cell is either
 * `true` (the policy admits the caller) or the reason it does not.
 */
const POLICIES: Record<string, AccessPolicy> = {
  public: [Public()],
  session: [Session()],
  sessionVerified: [Session({ contact: 'verified-email' })],
  sessionDemoRead: [Session({ demo: 'read' })],
  operator: [Operator()],
  mcpToken: [
    Token({ audience: 'mcp', scope: 'billing:account', subject: ['person', 'agent-for-person'] }),
  ],
  walletToken: [
    Token({ audience: 'wallet-mcp', scope: 'wallet:pay', subject: ['agent-for-person', 'agent'] }),
  ],
  agentWallet: [Token({ audience: 'agent-wallet', subject: ['agent'] })],
  key: [Machine({ credential: 'key' })],
  serviceToken: [Machine({ scope: 'billing:checkout' })],
  sessionOrKey: [Session(), Machine({ credential: 'key' })],
};

const ok = true;
const EXPECTED: Record<keyof typeof REQUESTS, Record<string, true | string>> = {
  anonymous: {
    public: ok,
    session: 'no_credential',
    sessionVerified: 'no_credential',
    sessionDemoRead: 'no_credential',
    operator: 'no_credential',
    mcpToken: 'no_credential',
    walletToken: 'no_credential',
    agentWallet: 'no_credential',
    key: 'no_credential',
    serviceToken: 'no_credential',
    sessionOrKey: 'no_credential',
  },
  link: {
    public: ok,
    session: 'no_credential',
    sessionVerified: 'no_credential',
    sessionDemoRead: 'no_credential',
    operator: 'no_credential',
    mcpToken: 'no_credential',
    walletToken: 'no_credential',
    agentWallet: 'no_credential',
    key: 'no_credential',
    serviceToken: 'no_credential',
    sessionOrKey: 'no_credential',
  },
  person: {
    public: ok,
    session: ok,
    sessionVerified: ok,
    sessionDemoRead: ok,
    operator: 'not_operator',
    mcpToken: 'audience_mismatch',
    walletToken: 'subject_not_admitted',
    agentWallet: 'subject_not_admitted',
    key: 'service_credential_required',
    serviceToken: 'service_credential_required',
    sessionOrKey: ok,
  },
  personUnverified: {
    public: ok,
    session: ok,
    sessionVerified: 'email_not_verified',
    sessionDemoRead: ok,
    operator: 'not_operator',
    mcpToken: 'audience_mismatch',
    walletToken: 'subject_not_admitted',
    agentWallet: 'subject_not_admitted',
    key: 'service_credential_required',
    serviceToken: 'service_credential_required',
    sessionOrKey: ok,
  },
  demo: {
    public: ok,
    session: 'demo_session',
    sessionVerified: 'demo_session',
    sessionDemoRead: ok,
    operator: 'demo_session',
    mcpToken: 'audience_mismatch',
    walletToken: 'subject_not_admitted',
    agentWallet: 'subject_not_admitted',
    key: 'service_credential_required',
    serviceToken: 'service_credential_required',
    sessionOrKey: 'demo_session',
  },
  operator: {
    public: ok,
    session: ok,
    sessionVerified: ok,
    sessionDemoRead: ok,
    operator: ok,
    mcpToken: 'audience_mismatch',
    walletToken: 'subject_not_admitted',
    agentWallet: 'subject_not_admitted',
    key: 'service_credential_required',
    serviceToken: 'service_credential_required',
    sessionOrKey: ok,
  },
  operatorOnMcp: {
    public: ok,
    session: 'audience_not_first_party',
    sessionVerified: 'audience_not_first_party',
    sessionDemoRead: 'audience_not_first_party',
    operator: 'audience_not_first_party',
    mcpToken: ok,
    walletToken: 'subject_not_admitted',
    agentWallet: 'subject_not_admitted',
    key: 'service_credential_required',
    serviceToken: 'service_credential_required',
    sessionOrKey: 'audience_not_first_party',
  },
  mcpPerson: {
    public: ok,
    session: 'audience_not_first_party',
    sessionVerified: 'audience_not_first_party',
    sessionDemoRead: 'audience_not_first_party',
    operator: 'audience_not_first_party',
    mcpToken: ok,
    walletToken: 'subject_not_admitted',
    agentWallet: 'subject_not_admitted',
    key: 'service_credential_required',
    serviceToken: 'service_credential_required',
    sessionOrKey: 'audience_not_first_party',
  },
  thirdPartyApp: {
    public: ok,
    session: 'acts_for_person',
    sessionVerified: 'acts_for_person',
    sessionDemoRead: 'acts_for_person',
    operator: 'acts_for_person',
    mcpToken: ok,
    walletToken: 'audience_mismatch',
    agentWallet: 'acts_for_person',
    key: 'service_credential_required',
    serviceToken: 'service_credential_required',
    sessionOrKey: 'acts_for_person',
  },
  walletAgent: {
    public: ok,
    session: 'acts_for_person',
    sessionVerified: 'acts_for_person',
    sessionDemoRead: 'acts_for_person',
    operator: 'acts_for_person',
    mcpToken: 'audience_mismatch',
    walletToken: ok,
    agentWallet: 'acts_for_person',
    key: 'service_credential_required',
    serviceToken: 'service_credential_required',
    sessionOrKey: 'acts_for_person',
  },
  selfAgent: {
    public: ok,
    session: 'subject_not_person',
    sessionVerified: 'subject_not_person',
    sessionDemoRead: 'subject_not_person',
    operator: 'subject_not_person',
    mcpToken: 'subject_not_admitted',
    walletToken: 'audience_mismatch',
    agentWallet: ok,
    key: 'service_credential_required',
    serviceToken: 'service_credential_required',
    sessionOrKey: 'subject_not_person',
  },
  machine: {
    public: ok,
    session: 'subject_not_person',
    sessionVerified: 'subject_not_person',
    sessionDemoRead: 'subject_not_person',
    operator: 'subject_not_person',
    mcpToken: 'subject_not_admitted',
    walletToken: 'subject_not_admitted',
    agentWallet: 'subject_not_admitted',
    key: 'service_credential_required',
    serviceToken: 'service_credential_required',
    sessionOrKey: 'subject_not_person',
  },
  serviceKey: {
    public: ok,
    session: 'service_credential_not_accepted',
    sessionVerified: 'service_credential_not_accepted',
    sessionDemoRead: 'service_credential_not_accepted',
    operator: 'service_credential_not_accepted',
    mcpToken: 'service_credential_not_accepted',
    walletToken: 'service_credential_not_accepted',
    agentWallet: 'service_credential_not_accepted',
    key: ok,
    serviceToken: 'service_token_required',
    sessionOrKey: ok,
  },
  serviceToken: {
    public: ok,
    session: 'service_credential_not_accepted',
    sessionVerified: 'service_credential_not_accepted',
    sessionDemoRead: 'service_credential_not_accepted',
    operator: 'service_credential_not_accepted',
    mcpToken: 'service_credential_not_accepted',
    walletToken: 'service_credential_not_accepted',
    agentWallet: 'service_credential_not_accepted',
    key: 'service_key_required',
    serviceToken: ok,
    sessionOrKey: 'service_key_required',
  },
};

describe('access policy: who each door admits', () => {
  for (const kind of REQUEST_KINDS) {
    for (const [name, policy] of Object.entries(POLICIES)) {
      it(`${kind} at ${name}: ${describePolicy(policy)}`, () => {
        const verdict = evaluate(policy, principal(kind), 'GET');
        expect(verdict.allowed ? true : verdict.reason).toBe(EXPECTED[kind][name]);
      });
    }
  }

  it('lets a demo session read where the door says so, and never write', () => {
    const door = [Session({ demo: 'read' })];
    expect(evaluate(door, principal('demo'), 'GET')).toEqual({ allowed: true });
    expect(evaluate(door, principal('demo'), 'HEAD')).toEqual({ allowed: true });
    expect(evaluate(door, principal('demo'), 'POST')).toEqual({
      allowed: false,
      reason: 'demo_session',
    });
    expect(evaluate(door, principal('demo'), '')).toEqual({
      allowed: false,
      reason: 'demo_session',
    });
  });

  it('asks a token door for its scope and its contact', () => {
    const scoped = [Token({ audience: 'mcp', scope: 'billing:pay', subject: ['person'] })];
    expect(evaluate(scoped, principal('mcpPerson'), 'POST')).toEqual({
      allowed: false,
      reason: 'scope_missing',
    });
    const verified = [Token({ audience: 'mcp', subject: ['person'], contact: 'verified-email' })];
    expect(evaluate(verified, principal('mcpPerson'), 'POST')).toEqual({ allowed: true });
    const unverified = principalOf(
      { user: { ...REQUESTS.mcpPerson.user, emailVerified: false } },
      AUDIENCES,
    );
    expect(evaluate(verified, unverified, 'POST')).toEqual({
      allowed: false,
      reason: 'email_not_verified',
    });
    const demo = principalOf({ user: { ...REQUESTS.mcpPerson.user, demo: true } }, AUDIENCES);
    expect(evaluate(verified, demo, 'GET')).toEqual({ allowed: false, reason: 'demo_session' });
  });

  it('takes a link in place of a credential, not beside one', () => {
    const link = [Public({ proof: 'link' })];
    for (const kind of REQUEST_KINDS) {
      const verdict = evaluate(link, principal(kind), 'POST');
      const expected = kind === 'anonymous' || kind === 'link' ? true : 'link_required';
      expect([kind, verdict.allowed ? true : verdict.reason]).toEqual([kind, expected]);
    }
    // Beside a session door the refusal is explained by the credential presented.
    expect(evaluate([Session(), ...link], principal('thirdPartyApp'), 'POST')).toEqual({
      allowed: false,
      reason: 'acts_for_person',
    });
    for (const proof of ['none', 'provider-signature', 'payment'] as const) {
      expect(evaluate([Public({ proof })], principal('machine'), 'POST')).toEqual({
        allowed: true,
      });
    }
  });

  it('takes the wallet grant in either spelling, and asks an agent on its own for none', () => {
    const wallet = routesOf(AppModule).find((r) => r.key === 'ALL /mcp/wallet')!.policy!;
    const base = { ...REQUESTS.walletAgent.user, scopes: [] as string[] };
    const withDetail = principalOf(
      { user: { ...base, authorizationDetails: [{ type: 'inite_wallet', limit: '5' }] } },
      AUDIENCES,
    );
    expect(evaluate(wallet, principal('walletAgent'), 'POST')).toEqual({ allowed: true });
    expect(evaluate(wallet, withDetail, 'POST')).toEqual({ allowed: true });
    expect(evaluate(wallet, principalOf({ user: base }, AUDIENCES), 'POST')).toEqual({
      allowed: false,
      reason: 'scope_missing',
    });
    const other = principalOf(
      { user: { ...base, authorizationDetails: [{ type: 'something_else' }] } },
      AUDIENCES,
    );
    expect(evaluate(wallet, other, 'POST')).toEqual({ allowed: false, reason: 'scope_missing' });
    const ownAgent = principalOf(
      { user: { ...REQUESTS.selfAgent.user, audience: [`${BASE}/mcp/wallet`] } },
      AUDIENCES,
    );
    expect(evaluate(wallet, ownAgent, 'POST')).toEqual({ allowed: true });
    for (const kind of ['person', 'mcpPerson', 'thirdPartyApp', 'machine', 'serviceKey'] as const) {
      expect([kind, evaluate(wallet, principal(kind), 'POST').allowed]).toEqual([kind, false]);
    }
  });

  it('keeps the wallet and the agent wallet to who each is for', () => {
    const routes = routesOf(AppModule);
    const admitted = (key: string) => {
      const route = routes.find((r) => r.key === key)!;
      return REQUEST_KINDS.filter(
        (kind) => evaluate(route.policy!, principal(kind), 'POST').allowed,
      );
    };
    expect(admitted('POST /v1/wallet/withdrawals')).toEqual([
      'person',
      'personUnverified',
      'operator',
    ]);
    expect(admitted('POST /v1/agent-wallet/payments')).toEqual(['selfAgent']);
    expect(admitted('POST /v1/checkout/sessions/:id/pay-from-wallet')).toEqual(['serviceKey']);
    expect(admitted('POST /v1/admin/treasury/payout')).toEqual(['operator']);
    expect(admitted('POST /webhooks/:railPath')).toEqual(REQUEST_KINDS);
    expect(admitted('POST /v1/public/fund/:address/card')).toEqual(REQUEST_KINDS);
  });

  it('asks a service token for the scope of the door', () => {
    expect(
      evaluate([Machine({ scope: 'billing:commitments' })], principal('serviceToken'), 'GET'),
    ).toEqual({ allowed: false, reason: 'scope_missing' });
  });

  it('explains a refusal by the door for the audience the token names', () => {
    const policy = [
      Session(),
      Token({ audience: 'wallet-mcp', scope: 'wallet:pay', subject: ['agent-for-person'] }),
      Token({ audience: 'mcp', scope: 'billing:pay', subject: ['person', 'agent-for-person'] }),
    ];
    expect(evaluate(policy, principal('thirdPartyApp'), 'POST')).toEqual({
      allowed: false,
      reason: 'scope_missing',
    });
  });
});

describe('access policy: naming the caller', () => {
  it('names each kind', () => {
    expect(Object.fromEntries(REQUEST_KINDS.map((k) => [k, principalLabel(principal(k))]))).toEqual(
      {
        anonymous: 'anonymous',
        link: 'link',
        person: 'person',
        personUnverified: 'person',
        demo: 'demo',
        operator: 'operator',
        operatorOnMcp: 'operator',
        mcpPerson: 'person',
        thirdPartyApp: 'agent-for-person',
        walletAgent: 'agent-for-person',
        selfAgent: 'agent',
        machine: 'machine',
        serviceKey: 'service-key',
        serviceToken: 'service-token',
      },
    );
  });

  it('reads the audience and the client', () => {
    expect(principal('person')).toMatchObject({
      audience: 'first-party',
      clientId: 'inite-billing',
    });
    expect(principal('mcpPerson')).toMatchObject({ audience: 'mcp', clientId: null, act: false });
    expect(principal('thirdPartyApp')).toMatchObject({
      audience: 'mcp',
      act: true,
      clientId: 'dcr_0123456789abcdef0123456789abcdef',
    });
    expect(principal('walletAgent').audience).toBe('wallet-mcp');
    expect(principal('selfAgent').audience).toBe('agent-wallet');
    expect(principal('serviceKey')).toMatchObject({ audience: 'none', clientId: 'atlas' });
    expect(principal('serviceToken')).toMatchObject({ clientId: 'svc_atlas' });
    expect(audienceKind([`${BASE}/mcp/s/some-server`], AUDIENCES).kind).toBe('mcp-gateway');
    expect(audienceKind(['https://elsewhere.test/mcp'], AUDIENCES).kind).toBe('other');
    expect(audienceKind(['dcr_abc'], AUDIENCES).kind).toBe('other');
    expect(audienceKind(undefined, AUDIENCES).kind).toBe('other');
    // Both a first-party client and a resource of billing's: the resource.
    expect(audienceKind(['atlas', `${BASE}/mcp`], AUDIENCES)).toEqual({
      kind: 'mcp',
      firstPartyClient: 'atlas',
    });
  });

  it('treats any non-resource audience as a session where the audience is not pinned', () => {
    const unpinned = audienceMap({ get: () => undefined } as any);
    expect(audienceKind(['whatever'], unpinned).kind).toBe('first-party');
    expect(audienceKind([], unpinned).kind).toBe('first-party');
    expect(audienceKind(['https://elsewhere.test/mcp'], unpinned).kind).toBe('other');
    expect(audienceKind(['https://billing.inite.ai/mcp'], unpinned).kind).toBe('mcp');
  });

  it('never carries a client id that is not a short plain string', () => {
    const odd = principalOf(
      { user: { ...REQUESTS.thirdPartyApp.user, actorClientId: 'a b\n"c"'.repeat(30) } },
      AUDIENCES,
    );
    expect(odd.clientId).toBeNull();
    const none = principalOf(
      { user: { ...REQUESTS.thirdPartyApp.user, actorClientId: { x: 1 } } },
      AUDIENCES,
    );
    expect(none.clientId).toBeNull();
  });

  it('groups routes by their first segment', () => {
    expect(groupOf('/v1/checkout/sessions/:id/pay')).toBe('checkout');
    expect(groupOf('/v1/admin/access/settings')).toBe('admin');
    expect(groupOf('/mcp/s/:slug')).toBe('mcp');
    expect(groupOf('/.well-known/oauth-protected-resource/mcp')).toBe('well-known');
    expect(groupOf('/')).toBe('root');
  });
});

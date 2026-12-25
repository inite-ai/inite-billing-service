import { audienceMap, principalOf, type Principal } from '../../src/access/principal';

/**
 * One request per kind of caller, as the guards leave it on `request.user`
 * (jwt.strategy.ts for a token, the service guards for a product).
 */
export const BASE = 'https://billing.test';
export const FIRST_PARTY = 'inite-billing';
const config = {
  get: (key: string) => ({ FRONTEND_URL: BASE, JWT_AUDIENCE: `${FIRST_PARTY},atlas` })[key],
};
export const AUDIENCES = audienceMap(config as any);

const PERSON = 'did:key:z6MkpersonAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const AGENT = 'did:web:auth.test:agents:dcr_0123456789abcdef0123456789abcdef';

const token = (claims: Record<string, unknown>) => ({
  userId: PERSON,
  roles: ['user'],
  email: 'person@example.test',
  emailVerified: true,
  audience: [FIRST_PARTY],
  scopes: [],
  ...claims,
});

export const REQUESTS = {
  anonymous: {},
  link: { checkoutLinkToken: 'link-token-placeholder' },
  person: { user: token({}) },
  personUnverified: { user: token({ emailVerified: false }) },
  demo: { user: token({ demo: true }) },
  operator: { user: token({ roles: ['user', 'admin'], platformRole: 'superadmin' }) },
  /** An operator's token issued for the MCP endpoint, not for a first-party app. */
  operatorOnMcp: {
    user: token({
      roles: ['user', 'admin'],
      platformRole: 'superadmin',
      audience: [`${BASE}/mcp`],
      scopes: ['billing:account'],
    }),
  },
  /** The person's own token for the MCP endpoint, nobody acting for them. */
  mcpPerson: { user: token({ audience: [`${BASE}/mcp`], scopes: ['billing:account'] }) },
  /** An application the person connected: `act`, issued for the MCP endpoint. */
  thirdPartyApp: {
    user: token({
      audience: [`${BASE}/mcp`],
      scopes: ['billing:account'],
      actor: AGENT,
      actorClientId: 'dcr_0123456789abcdef0123456789abcdef',
    }),
  },
  /** An agent acting for the person with the wallet grant. */
  walletAgent: {
    user: token({
      audience: [`${BASE}/mcp/wallet`],
      scopes: ['wallet:pay'],
      actor: AGENT,
      actorClientId: 'dcr_0123456789abcdef0123456789abcdef',
    }),
  },
  /** An agent on its own identity. */
  selfAgent: {
    user: token({
      userId: AGENT,
      email: undefined,
      emailVerified: false,
      audience: [`${BASE}/v1/agent-wallet`],
    }),
  },
  /** A `client_credentials` client as its own subject, with a token for the MCP endpoint. */
  machine: {
    user: token({
      userId: 'dcr_fedcba9876543210fedcba9876543210',
      email: undefined,
      emailVerified: false,
      audience: [`${BASE}/mcp`],
      scopes: ['billing:account'],
    }),
  },
  serviceKey: {
    user: {
      userId: null,
      roles: ['service'],
      isService: true,
      serviceId: 's1',
      serviceCode: 'atlas',
    },
  },
  serviceToken: {
    user: {
      userId: null,
      roles: ['service'],
      isService: true,
      serviceId: 's1',
      serviceCode: 'atlas',
      clientId: 'svc_atlas',
      scopes: ['billing:checkout'],
    },
  },
} satisfies Record<string, { user?: Record<string, unknown>; checkoutLinkToken?: string }>;

export type RequestKind = keyof typeof REQUESTS;
export const REQUEST_KINDS = Object.keys(REQUESTS) as RequestKind[];

export const principal = (kind: RequestKind): Principal => principalOf(REQUESTS[kind], AUDIENCES);

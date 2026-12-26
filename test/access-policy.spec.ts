import { readFileSync, readdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { AppModule } from '../src/app.module';
import {
  Access,
  Machine,
  Operator,
  Public,
  Session,
  Token,
  declaredAccess,
  isAgentCallable,
  type AccessDoor,
} from '../src/common/access-policy';
import { controllersOf, routesOf, type RouteRecord } from './support/route-inventory';

/**
 * The access-policy ratchet. No database, no Redis, no HTTP: it reads the
 * decorators of every registered route.
 *
 * - A route says who it is for with `@Access(...)`, on the handler or on its
 *   controller, or it is one of the routes that predate the vocabulary and
 *   are listed in `access-policy.baseline.json` with the guards they had.
 * - The baseline only loses entries. A new route cannot be added to it by
 *   the update command below, and a route in it whose guards change fails
 *   here until the change is written into the file, where a reviewer sees it.
 * - A declaration has to be one the guards beside it can honour, or say that
 *   it is a target: `@Access(..., { enforced: false })`. The guards on such a
 *   route admit more callers than the policy names; the interceptor in
 *   src/access compares each request with it and, by default, only records
 *   the ones it would refuse. Those routes are listed in
 *   `access-policy.targets.json`, and that list only loses entries too.
 *
 * After declaring a baseline route, drop its entry:
 *   UPDATE_ACCESS_BASELINE=1 npx jest test/access-policy.spec.ts
 */
const BASELINE_FILE = join(__dirname, 'access-policy.baseline.json');
const TARGETS_FILE = join(__dirname, 'access-policy.targets.json');

type Baseline = Record<string, string[]>;

type DoorKind = AccessDoor['door'];

/**
 * What each guard can let in. A guard that only narrows what an earlier one
 * admitted (roles, demo sessions, audience and scope) admits nothing itself.
 * A guard missing from this table fails the test: decide what it admits.
 */
const GUARD_ADMITS: Record<string, DoorKind[]> = {
  JwtAuthGuard: ['session', 'token', 'operator'],
  JwtOrServiceGuard: ['session', 'token', 'machine'],
  ServiceAuthGuard: ['machine'],
  ServiceTokenGuard: ['machine'],
  ServiceCallerGuard: ['machine'],
  OptionalServiceGuard: ['public', 'machine'],
  CheckoutLinkOrJwtGuard: ['public', 'session', 'token'],
  CheckoutLinkOrJwtOrServiceGuard: ['public', 'session', 'token', 'machine'],
  AgentTokenGuard: ['token'],
  SelfAgentGuard: ['token'],
  RolesGuard: [],
  // Narrows too, and is what makes a session behind it an operator's.
  ServiceOrOperatorGuard: ['operator'],
  NoDemoGuard: [],
  McpResourceGuard: [],
  McpGatewayResourceGuard: [],
  // Asks for no credential: it counts the starts for a wallet address.
  FundAddressLimitGuard: ['public'],
};

function admitted(route: RouteRecord): Set<DoorKind> {
  if (route.guards.length === 0) return new Set<DoorKind>(['public']);
  return new Set(route.guards.flatMap((g) => GUARD_ADMITS[g] ?? []));
}

/**
 * Guards that let in any token the identity provider signed for any accepted
 * audience. A policy beside one of them names fewer callers than it admits,
 * unless the route is an operator's (RolesGuard narrows it to the claim) or a
 * service key's or an operator's (ServiceOrOperatorGuard does).
 */
const ADMITS_ANY_TOKEN = [
  'JwtAuthGuard',
  'JwtOrServiceGuard',
  'CheckoutLinkOrJwtGuard',
  'CheckoutLinkOrJwtOrServiceGuard',
];

const operatorOnly = (route: RouteRecord) =>
  route.guards.includes('RolesGuard') && route.roles.includes('admin');

/** A service key or an operator: JwtOrServiceGuard narrowed by ServiceOrOperatorGuard. */
const keyOrOperator = (route: RouteRecord) =>
  route.guards.join() === 'JwtOrServiceGuard,ServiceOrOperatorGuard';

/** Why this declaration cannot be true of this route as it is guarded, or nothing. */
function contradictions(route: RouteRecord): string[] {
  const policy = route.policy ?? [];
  const problems: string[] = [];
  const can = admitted(route);
  for (const door of policy) {
    if (!can.has(door.door)) {
      problems.push(`declares ${door.door}, which [${route.guards.join(', ')}] cannot admit`);
    }
  }
  const kinds = policy.map((d) => d.door);
  if (route.guards.includes('ServiceOrOperatorGuard')) {
    const keyAndOperator =
      kinds.length === 2 &&
      kinds.includes('operator') &&
      policy.some((d) => d.door === 'machine' && d.credential === 'key');
    if (!keyOrOperator(route) || !keyAndOperator) {
      problems.push(
        'a key-or-operator route is JwtOrServiceGuard + ServiceOrOperatorGuard, and declares those two doors',
      );
    }
  } else if (
    operatorOnly(route) !== kinds.includes('operator') ||
    (operatorOnly(route) && kinds.length > 1)
  ) {
    problems.push(
      'an operator route is JwtAuthGuard + RolesGuard + @Roles(admin), and nothing else',
    );
  }
  const tokenDoor = policy.find((d) => d.door === 'machine' && d.credential === 'token');
  const keyDoor = policy.some((d) => d.door === 'machine' && d.credential === 'key');
  const takesToken = route.guards.some(
    (g) => g === 'ServiceTokenGuard' || g === 'ServiceCallerGuard',
  );
  const onlyKey = route.guards.length === 1 && route.guards[0] === 'ServiceAuthGuard';
  const onlyMachine =
    route.guards.length > 0 && route.guards.every((g) => GUARD_ADMITS[g]?.join() === 'machine');
  if (takesToken !== Boolean(tokenDoor)) {
    problems.push(
      'a service-token door needs ServiceTokenGuard or ServiceCallerGuard, and they need it',
    );
  }
  if (tokenDoor && tokenDoor.door === 'machine' && tokenDoor.credential === 'token') {
    if (tokenDoor.scope !== route.serviceScope) {
      problems.push(`declares scope ${tokenDoor.scope}, @ServiceScope is ${route.serviceScope}`);
    }
  }
  if ((onlyKey || route.guards.includes('ServiceCallerGuard')) && !keyDoor) {
    problems.push('the guard takes an x-api-key; the policy has no key door');
  }
  if (keyDoor && route.guards.length === 1 && route.guards[0] === 'ServiceTokenGuard') {
    problems.push('declares a key door; ServiceTokenGuard takes no x-api-key');
  }
  if (onlyMachine && kinds.some((k) => k !== 'machine')) {
    problems.push('only a service can pass these guards');
  }
  return problems;
}

describe('access policy', () => {
  const routes = routesOf(AppModule);
  const baseline: Baseline = JSON.parse(readFileSync(BASELINE_FILE, 'utf8'));
  const undeclared = routes.filter((r) => !r.policy);
  const targets: string[] = JSON.parse(readFileSync(TARGETS_FILE, 'utf8'));
  const unenforced = routes.filter((r) => r.policy && r.enforced === false);

  if (process.env.UPDATE_ACCESS_BASELINE) {
    // Shrink only: keeps the entries that are still undeclared routes, adds none.
    const keep = new Set(undeclared.map((r) => r.key));
    const next = Object.fromEntries(Object.entries(baseline).filter(([key]) => keep.has(key)));
    writeFileSync(BASELINE_FILE, `${JSON.stringify(next, null, 2)}\n`);
    Object.keys(baseline).forEach((key) => delete baseline[key]);
    Object.assign(baseline, next);
    // The same for the targets: entries leave when a route's guards hold to its policy.
    const open = new Set(unenforced.map((r) => r.key));
    const still = targets.filter((key) => open.has(key));
    writeFileSync(TARGETS_FILE, `${JSON.stringify(still, null, 2)}\n`);
    targets.splice(0, targets.length, ...still);
  }

  it('finds every controller in the source tree', () => {
    const declared = (function count(dir: string): number {
      return readdirSync(dir, { withFileTypes: true }).reduce((sum, entry) => {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) return sum + count(path);
        if (!entry.name.endsWith('.ts')) return sum;
        return sum + (readFileSync(path, 'utf8').match(/^@Controller\(/gm)?.length ?? 0);
      }, 0);
    })(join(__dirname, '..', 'src'));
    // A controller no module registers serves nothing; one the walk misses is unchecked.
    expect(controllersOf(AppModule).length).toBe(declared);
    expect(routes.length).toBeGreaterThan(0);
  });

  it('lists each route once', () => {
    const keys = routes.map((r) => r.key);
    expect(keys.filter((key, i) => keys.indexOf(key) !== i)).toEqual([]);
  });

  it('knows what every guard admits', () => {
    const unknown = [...new Set(routes.flatMap((r) => r.guards))].filter(
      (g) => !(g in GUARD_ADMITS),
    );
    expect(unknown).toEqual([]);
  });

  it('has a declared policy for every route outside the baseline', () => {
    const missing = undeclared.filter((r) => !(r.key in baseline));
    expect(missing.map((r) => `${r.key} (${r.controller}.${r.handler}): add @Access(...)`)).toEqual(
      [],
    );
  });

  it('has no route left without a declared policy', () => {
    expect(undeclared.map((r) => r.key)).toEqual([]);
    expect(baseline).toEqual({});
  });

  it('has no baseline entry for a route that is declared or gone', () => {
    const open = new Set(undeclared.map((r) => r.key));
    expect(Object.keys(baseline).filter((key) => !open.has(key))).toEqual([]);
  });

  it('keeps the guards of a baseline route as recorded', () => {
    const changed = undeclared
      .filter((r) => r.key in baseline && baseline[r.key].join() !== r.guards.join())
      .map(
        (r) => `${r.key}: recorded [${baseline[r.key].join(', ')}], now [${r.guards.join(', ')}]`,
      );
    expect(changed).toEqual([]);
  });

  it('declares nothing the guards on the route cannot honour', () => {
    const wrong = routes
      .filter((r) => r.policy && r.enforced !== false)
      .flatMap((r) => contradictions(r).map((problem) => `${r.key}: ${problem}`));
    expect(wrong).toEqual([]);
  });

  it('marks as a target every policy beside a guard that admits any token', () => {
    const unmarked = routes
      .filter((r) => r.policy && r.enforced !== false && !operatorOnly(r) && !keyOrOperator(r))
      .filter((r) => r.guards.some((g) => ADMITS_ANY_TOKEN.includes(g)))
      .map((r) => `${r.key}: [${r.guards.join(', ')}] admits more than the policy names`);
    expect(unmarked).toEqual([]);
  });

  it('lists every target policy, and the list only shrinks', () => {
    const listed = new Set(targets);
    expect(unenforced.filter((r) => !listed.has(r.key)).map((r) => r.key)).toEqual([]);
    const open = new Set(unenforced.map((r) => r.key));
    expect(targets.filter((key) => !open.has(key))).toEqual([]);
  });

  it('reads a target from the same place as its policy', () => {
    @Access(Session(), { enforced: false })
    class Sample {
      @Access(Operator())
      own() {}
      inherited() {}
    }
    expect(declaredAccess(Sample.prototype.own, Sample)).toEqual({
      policy: [{ door: 'operator' }],
      enforced: true,
    });
    expect(declaredAccess(Sample.prototype.inherited, Sample)).toEqual({
      policy: [{ door: 'session' }],
      enforced: false,
    });
    expect(declaredAccess(Sample.prototype.inherited, class {})).toBeUndefined();
    expect(() => Access({ enforced: false })).toThrow(/at least one door/);
  });

  it('refuses an empty policy', () => {
    expect(() => Access()).toThrow(/at least one door/);
  });

  it('reads a policy from the handler before the controller', () => {
    @Access(Operator())
    class Sample {
      @Access(Public({ proof: 'link' }), Session({ contact: 'verified-email' }))
      own() {}
      inherited() {}
    }
    const read = (target: object) => Reflect.getMetadata('accessPolicy', target);
    expect(read(Sample.prototype.own)).toEqual([
      { door: 'public', proof: 'link' },
      { door: 'session', contact: 'verified-email' },
    ]);
    expect(read(Sample.prototype.inherited)).toBeUndefined();
    expect(read(Sample)).toEqual([{ door: 'operator' }]);
  });

  it('says whether an agent may call', () => {
    const forAgents = Token({
      audience: 'wallet-mcp',
      scope: 'wallet:pay',
      subject: ['agent-for-person', 'agent'],
    });
    const forThePerson = Token({ audience: 'mcp', scope: 'billing:account', subject: ['person'] });
    expect(isAgentCallable([Session(), forAgents])).toBe(true);
    expect(isAgentCallable([Session(), forThePerson, Machine({ credential: 'key' })])).toBe(false);
    expect(isAgentCallable([Machine({ scope: 'billing:checkout' }), Public()])).toBe(false);
  });
});

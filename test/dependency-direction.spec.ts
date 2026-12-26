import * as fs from 'fs';
import * as path from 'path';
import {
  controllerImports,
  cyclesOf,
  fileCycles,
  folderPairs,
  forwardRefInjections,
  LAYERS,
  moduleEdgesOf,
  moduleGraph,
  sourceFiles,
  SRC,
  upwardImports,
} from './helpers/import-graph';

/**
 * Which way the imports go, and that the Nest modules form no cycle.
 *
 * Nothing stops a shared helper from importing the feature it was written
 * for, a payment rail from reaching into the state machine that drives it, or
 * two modules from importing each other behind a `forwardRef`. All of it
 * compiles and passes every other test. This is the ratchet against it, the
 * same one INITE Auth has (`dependency-direction.spec.ts` there).
 *
 *  - `src/common` imports only `src/common`; `src/adapters` (the rails)
 *    imports only itself and `src/common`. An import that goes up fails
 *    unless the baseline lists it.
 *  - Only a controller or a module file imports a controller.
 *  - No two files load each other, directly or through others (`import type`
 *    does not count: it is gone when the code runs).
 *  - The `imports` of the `*.module.ts` files form no cycle, and nothing is
 *    wired with `forwardRef`: neither a module nor an injected service.
 *  - Two folders whose files import each other are listed in the baseline as
 *    a pair. A new pair fails.
 *  - The baseline (`dependency-direction.baseline.json`) is today's
 *    exceptions, each with the reason it is there and what removes it. An
 *    entry that is no longer needed fails, so it is taken out; a count above
 *    the ceiling fails, so none is put in.
 */
const BASELINE = path.join(__dirname, 'dependency-direction.baseline.json');
/** How many exceptions of each kind there are today. Never raise one. */
const CEILING = {
  commonToFeature: 10,
  adaptersToFeature: 1,
  controllerImports: 0,
  fileCycles: 0,
  moduleCycles: 0,
  forwardRefs: 0,
  folderPairs: 15,
};

type Kind = keyof typeof CEILING;
type Baseline = Record<Kind, Record<string, { reason: string }>>;

const baseline = JSON.parse(fs.readFileSync(BASELINE, 'utf8')) as Baseline;

/**
 * A rail's import of a feature is listed by what it reaches, not by the file
 * that reaches: `adapters -> payment-orchestrator/operator-items`. The rule
 * is about the layer, and a file of a rail may be split without the list
 * changing.
 */
const byTarget = (entries: string[]): string[] =>
  [...new Set(entries.map((entry) => `adapters -> ${entry.split(' -> ')[1]}`))].sort();

const graph = moduleGraph();
const arrow = (e: { from: string; to: string }) => `${e.from} -> ${e.to}`;
const today: Record<Kind, string[]> = {
  commonToFeature: upwardImports('common'),
  adaptersToFeature: byTarget(upwardImports('adapters')),
  controllerImports: controllerImports(),
  fileCycles: fileCycles(),
  moduleCycles: cyclesOf(graph.edges),
  forwardRefs: [...graph.edges.filter((e) => e.forwardRef).map(arrow), ...forwardRefInjections()],
  folderPairs: Object.keys(folderPairs()),
};

/** What is there today and not excused, and what is excused and no longer there. */
function against(kind: Kind): { unlisted: string[]; stale: string[] } {
  const listed = Object.keys(baseline[kind]);
  return {
    unlisted: today[kind].filter((entry) => !listed.includes(entry)),
    stale: listed.filter((entry) => !today[kind].includes(entry)),
  };
}

describe('imports go down the layers', () => {
  const files = sourceFiles();

  it('reads the tree it is about', () => {
    expect(files.length).toBeGreaterThanOrEqual(380);
    expect(files).toContain('common/request-context.ts');
    expect(files).toContain('adapters/crypto/crypto.adapter.ts');
    expect(files.filter((f) => f.endsWith('.spec.ts'))).toEqual([]);
    for (const layer of Object.keys(LAYERS)) {
      expect(fs.existsSync(path.join(SRC, layer))).toBe(true);
    }
  });

  it('an import of a feature from src/common is in the baseline or fails', () => {
    expect(against('commonToFeature').unlisted).toEqual([]);
  });

  it('an import of a feature from a payment rail is in the baseline or fails', () => {
    expect(against('adaptersToFeature').unlisted).toEqual([]);
  });

  it('only a controller or a module file imports a controller', () => {
    expect(against('controllerImports').unlisted).toEqual([]);
  });

  it('files that load each other are in the baseline or fail', () => {
    expect(against('fileCycles').unlisted).toEqual([]);
  });

  it('sees files that load each other, and not a type-only import', () => {
    const tree: Record<string, string> = {
      'a/one.ts': "import { two } from './two';",
      'a/two.ts': "import { three } from '../b/three';\nimport type { One } from './one';",
      'b/three.ts': "export { one } from '../a/one';\nimport { four } from './four';",
      'b/four.ts': "import type { Three } from './three';",
      'b/five.ts': "export type { Four } from './four';\nimport { x } from './five';",
    };
    expect(fileCycles(Object.keys(tree), (file) => tree[file])).toEqual([
      'a/one <-> a/two <-> b/three',
      'b/five',
    ]);
  });

  it('two folders that import each other are in the baseline or fail', () => {
    expect(against('folderPairs').unlisted).toEqual([]);
  });

  it('sees such imports when there are some', () => {
    const tree: Record<string, string> = {
      'common/clock.ts': "import { x } from './duration';\nimport { y } from './dto/z';",
      'common/dto/checkout.dto.ts':
        "import { CHAINS } from '../../adapters/crypto/chains';\nexport * from '../../admin/roles';",
      'common/lazy.ts': "export const load = () => import('../auth/auth.service');",
      'adapters/stripe/stripe.adapter.ts':
        "import { a } from '../../common/money';\nimport { b } from '../../checkout/checkout.service';",
      'adapters/crypto/ledger.ts': "import { c } from './chains';",
      'checkout/checkout.service.ts':
        "import { d } from '../adapters/stripe/stripe.adapter';\nimport { C } from '../orders/orders.controller';",
      'orders/orders.controller.ts': "import { e } from '../checkout/checkout.service';",
      'orders/orders.module.ts': "import { C } from './orders.controller';",
    };
    const names = Object.keys(tree);
    const read = (file: string) => tree[file];
    expect(upwardImports('common', names, read)).toEqual([
      'common/dto/checkout.dto.ts -> adapters/crypto/chains',
      'common/dto/checkout.dto.ts -> admin/roles',
      'common/lazy.ts -> auth/auth.service',
    ]);
    expect(byTarget(upwardImports('adapters', names, read))).toEqual([
      'adapters -> checkout/checkout.service',
    ]);
    expect(controllerImports(names, read)).toEqual([
      'checkout/checkout.service.ts -> orders/orders.controller',
    ]);
    expect(folderPairs(names, read)).toEqual({
      'adapters <-> checkout': ['adapters/stripe/stripe.adapter.ts -> checkout/checkout.service'],
      // One import each way: the pair is reported with the first folder's.
      'adapters <-> common': ['adapters/stripe/stripe.adapter.ts -> common/money'],
      'checkout <-> orders': ['checkout/checkout.service.ts -> orders/orders.controller'],
    });
    expect(
      forwardRefInjections(['a/a.service.ts', 'a/a.module.ts', 'b/b.service.ts'], (file) =>
        file === 'b/b.service.ts'
          ? 'constructor(private readonly b: B) {}'
          : '@Inject(forwardRef(() => B)) b: B, @Inject(forwardRef(() => C)) c: C',
      ),
    ).toEqual(['a/a.service.ts: 2']);
  });
});

describe('the Nest modules import each other in one direction', () => {
  it('reads the modules from the *.module.ts files', () => {
    expect(graph.modules.length).toBeGreaterThanOrEqual(40);
    expect(graph.modules.filter((m, i) => graph.modules.indexOf(m) !== i)).toEqual([]);
    const edges = graph.edges.map(arrow);
    for (const known of [
      'AppModule -> PaymentOrchestratorModule',
      'PaymentOrchestratorModule -> CreditsModule',
      'CheckoutModule -> PaymentOrchestratorModule',
      'WalletModule -> CheckoutModule',
    ]) {
      expect(edges).toContain(known);
    }
  });

  it('a cycle is in the baseline or fails', () => {
    expect(against('moduleCycles').unlisted).toEqual([]);
  });

  it('a forwardRef, between modules or in a constructor, is in the baseline or fails', () => {
    expect(against('forwardRefs').unlisted).toEqual([]);
  });

  it('reads plain, forwardRef and configured imports', () => {
    const found = moduleEdgesOf(`
      @Global()
      @Module({
        imports: [AModule, forwardRef(() => BModule), CModule.forRoot({ imports: [Inner] })],
        providers: [Service],
      })
      export class XModule {}
      @Injectable()
      export class Service {}
    `);
    expect(found).toEqual({
      modules: ['XModule'],
      edges: [
        { from: 'XModule', to: 'AModule', forwardRef: false },
        { from: 'XModule', to: 'BModule', forwardRef: true },
        { from: 'XModule', to: 'CModule', forwardRef: false },
      ],
    });
  });

  it('finds a cycle of two, a longer one, and none in a tree', () => {
    const edges = (...pairs: string[]) =>
      pairs.map((p) => ({ from: p.split('>')[0], to: p.split('>')[1] }));
    expect(cyclesOf(edges('A>B', 'B>C', 'A>C'))).toEqual([]);
    expect(cyclesOf(edges('B>A', 'A>B', 'B>C'))).toEqual(['A -> B -> A']);
    expect(cyclesOf(edges('C>A', 'A>B', 'B>C', 'B>A', 'D>D'))).toEqual([
      'A -> B -> A',
      'A -> B -> C -> A',
      'D -> D',
    ]);
  });
});

describe('the baseline only shrinks', () => {
  it.each(Object.keys(CEILING) as Kind[])('%s', (kind) => {
    const stale = against(kind).stale.map(
      (entry) => `${entry}: no longer an exception, take it out of the baseline`,
    );
    expect(stale).toEqual([]);
    for (const [entry, { reason }] of Object.entries(baseline[kind])) {
      expect({ entry, reason: reason.trim() === '' ? 'missing' : 'given' }).toEqual({
        entry,
        reason: 'given',
      });
    }
    expect(Object.keys(baseline[kind]).length).toBeLessThanOrEqual(CEILING[kind]);
  });
});

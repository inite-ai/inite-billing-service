import * as fs from 'fs';
import * as path from 'path';
import * as ts from 'typescript';

/**
 * Two graphs read from the source text, without loading the application:
 * which file imports which (for the direction rules), and which Nest module
 * imports which (for cycles). The same reading INITE Auth's
 * `dependency-direction.spec.ts` does, with the layers of this service.
 */
export const SRC = path.resolve(__dirname, '../../src');

/**
 * The layers, lowest first. A folder imports itself and what is below it:
 * `common` nothing else, `adapters` (the payment rails) only `common`.
 * Every other folder of `src` is a feature.
 */
export const LAYERS: Record<string, string[]> = {
  common: ['common'],
  adapters: ['adapters', 'common'],
};

const isTestFile = (file: string): boolean =>
  /(^|\/)__tests__\//.test(file) || /\.spec\.ts$/.test(file);

/** Every `.ts` file under `dir`, as a path relative to `src`, tests left out. */
export function sourceFiles(dir = SRC): string[] {
  const out: string[] = [];
  const walk = (at: string) => {
    for (const entry of fs.readdirSync(at, { withFileTypes: true })) {
      const full = path.join(at, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith('.ts')) out.push(path.relative(SRC, full));
    }
  };
  walk(dir);
  return out.filter((f) => !isTestFile(f)).sort();
}

/** The relative module specifiers a source text imports, re-exports or requires. */
export function relativeImports(text: string): string[] {
  return ts
    .preProcessFile(text, true, true)
    .importedFiles.map((f) => f.fileName)
    .filter((name) => name.startsWith('.'));
}

/** The top folder of `src` a relative import lands in ('' for a file directly in `src`). */
export function importedFolder(fromFile: string, specifier: string): string {
  const target = path.normalize(path.join(path.dirname(fromFile), specifier));
  const parts = target.split(path.sep);
  return parts.length > 1 ? parts[0]! : '';
}

type Read = (file: string) => string;
const fromDisk: Read = (f) => fs.readFileSync(path.join(SRC, f), 'utf8');
const targetOf = (file: string, specifier: string): string =>
  path
    .normalize(path.join(path.dirname(file), specifier))
    .split(path.sep)
    .join('/');

/**
 * A file of a layer importing a folder above it, as
 * `<file> -> <folder>/<rest>`. `read` is replaceable so the rule can be
 * shown to fail on a made-up tree.
 */
export function upwardImports(
  layer: string,
  files: string[] = sourceFiles(),
  read: Read = fromDisk,
): string[] {
  const allowed = LAYERS[layer]!;
  const out: string[] = [];
  for (const file of files.filter((f) => f.startsWith(`${layer}/`))) {
    for (const specifier of relativeImports(read(file))) {
      if (allowed.includes(importedFolder(file, specifier))) continue;
      out.push(`${file} -> ${targetOf(file, specifier)}`);
    }
  }
  return [...new Set(out)].sort();
}

/** A file that is not a controller or a module importing a controller: `<file> -> <controller>`. */
export function controllerImports(
  files: string[] = sourceFiles(),
  read: Read = fromDisk,
): string[] {
  const out: string[] = [];
  for (const file of files.filter((f) => !/\.(controller|module)\.ts$/.test(f))) {
    for (const specifier of relativeImports(read(file))) {
      if (/\.controller$/.test(specifier)) out.push(`${file} -> ${targetOf(file, specifier)}`);
    }
  }
  return [...new Set(out)].sort();
}

/**
 * Two folders of `src` whose files import each other, as `a <-> b`, and the
 * imports that go the rarer way (the ones to move to undo the pair).
 */
export function folderPairs(
  files: string[] = sourceFiles(),
  read: Read = fromDisk,
): Record<string, string[]> {
  const top = (file: string) => (file.includes('/') ? file.split('/')[0]! : '');
  const edges = new Map<string, string[]>();
  for (const file of files) {
    for (const specifier of relativeImports(read(file))) {
      const to = importedFolder(file, specifier);
      const from = top(file);
      if (!from || !to || from === to) continue;
      const key = `${from}>${to}`;
      edges.set(key, [...(edges.get(key) ?? []), `${file} -> ${targetOf(file, specifier)}`]);
    }
  }
  const out: Record<string, string[]> = {};
  for (const key of [...edges.keys()].sort()) {
    const [a, b] = key.split('>') as [string, string];
    const back = edges.get(`${b}>${a}`);
    if (!back || a > b) continue;
    const forth = edges.get(key)!;
    out[`${a} <-> ${b}`] = [...new Set(forth.length <= back.length ? forth : back)].sort();
  }
  return out;
}

/** Every `forwardRef(` in a file that is not a module file, as `<file>: <n>`. */
export function forwardRefInjections(
  files: string[] = sourceFiles(),
  read: Read = fromDisk,
): string[] {
  return files
    .filter((f) => !f.endsWith('.module.ts'))
    .map((f) => ({ f, n: (read(f).match(/\bforwardRef\(/g) ?? []).length }))
    .filter(({ n }) => n > 0)
    .map(({ f, n }) => `${f}: ${n}`);
}

/** The relative files a source text loads when it runs: `import type` and `export type` left out. */
function loadedFiles(file: string, text: string): string[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, false);
  const out: string[] = [];
  for (const statement of source.statements) {
    const typeOnly =
      (ts.isImportDeclaration(statement) && statement.importClause?.isTypeOnly) ||
      (ts.isExportDeclaration(statement) && statement.isTypeOnly);
    if (typeOnly) continue;
    if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) continue;
    const specifier = statement.moduleSpecifier;
    if (specifier && ts.isStringLiteral(specifier) && specifier.text.startsWith('.')) {
      out.push(targetOf(file, specifier.text));
    }
  }
  return out;
}

/**
 * Files that load each other, directly or through others: each group once,
 * its files in alphabetical order, joined by ` <-> `. Inside such a group a
 * class can be undefined when the file that names it runs, which is what
 * `forwardRef` in a constructor is there to paper over.
 */
export function fileCycles(files: string[] = sourceFiles(), read: Read = fromDisk): string[] {
  const names = new Set(files.map((f) => f.replace(/\.ts$/, '')));
  const next = new Map<string, string[]>();
  for (const file of files) {
    const targets = loadedFiles(file, read(file))
      .map((t) => (names.has(t) ? t : `${t}/index`))
      .filter((t) => names.has(t));
    next.set(file.replace(/\.ts$/, ''), targets);
  }
  // Tarjan's strongly connected components.
  let counter = 0;
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const groups: string[] = [];
  const visit = (v: string) => {
    index.set(v, counter);
    low.set(v, counter);
    counter += 1;
    stack.push(v);
    onStack.add(v);
    for (const w of next.get(v) ?? []) {
      if (!index.has(w)) {
        visit(w);
        low.set(v, Math.min(low.get(v)!, low.get(w)!));
      } else if (onStack.has(w)) {
        low.set(v, Math.min(low.get(v)!, index.get(w)!));
      }
    }
    if (low.get(v) !== index.get(v)) return;
    const group: string[] = [];
    for (;;) {
      const w = stack.pop()!;
      onStack.delete(w);
      group.push(w);
      if (w === v) break;
    }
    if (group.length > 1 || (next.get(v) ?? []).includes(v))
      groups.push(group.sort().join(' <-> '));
  };
  for (const name of [...names].sort()) if (!index.has(name)) visit(name);
  return groups.sort();
}

export interface ModuleEdge {
  from: string;
  to: string;
  /** Written as `forwardRef(() => X)`: Nest is told the two may load in either order. */
  forwardRef: boolean;
}

/** The class a member of an `imports: [...]` array names; undefined for anything else. */
function importedModule(node: ts.Expression): { name: string; forwardRef: boolean } | undefined {
  if (ts.isIdentifier(node)) return { name: node.text, forwardRef: false };
  if (!ts.isCallExpression(node)) return undefined;
  const callee = node.expression;
  // forwardRef(() => XModule)
  if (ts.isIdentifier(callee) && callee.text === 'forwardRef') {
    const fn = node.arguments[0];
    if (fn && ts.isArrowFunction(fn) && ts.isIdentifier(fn.body)) {
      return { name: fn.body.text, forwardRef: true };
    }
    return undefined;
  }
  // XModule.forRoot(...), XModule.registerAsync(...)
  if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression)) {
    return { name: callee.expression.text, forwardRef: false };
  }
  return undefined;
}

/** The argument of a class's `@Module({...})`; undefined when it is not a module. */
function moduleOptions(node: ts.ClassDeclaration): ts.Expression | null | undefined {
  for (const decorator of ts.getDecorators(node) ?? []) {
    const call = decorator.expression;
    if (!ts.isCallExpression(call) || !ts.isIdentifier(call.expression)) continue;
    if (call.expression.text === 'Module') return call.arguments[0] ?? null;
  }
  return undefined;
}

/** The members of `imports: [...]` in a `@Module` argument. */
function importsOf(options: ts.Expression | null): ts.Expression[] {
  if (!options || !ts.isObjectLiteralExpression(options)) return [];
  return options.properties.flatMap((property) =>
    ts.isPropertyAssignment(property) &&
    property.name.getText() === 'imports' &&
    ts.isArrayLiteralExpression(property.initializer)
      ? [...property.initializer.elements]
      : [],
  );
}

/** The `imports` of every `@Module({...})` class in one source text. */
export function moduleEdgesOf(text: string): { modules: string[]; edges: ModuleEdge[] } {
  const source = ts.createSourceFile('m.ts', text, ts.ScriptTarget.ES2022, true);
  const modules: string[] = [];
  const edges: ModuleEdge[] = [];
  const visit = (node: ts.Node) => {
    const options = ts.isClassDeclaration(node) && node.name ? moduleOptions(node) : undefined;
    if (options !== undefined) {
      const from = (node as ts.ClassDeclaration).name!.text;
      modules.push(from);
      for (const element of importsOf(options)) {
        const imported = importedModule(element);
        if (imported) edges.push({ from, to: imported.name, forwardRef: imported.forwardRef });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { modules, edges };
}

/** The module graph of the application: its own modules and the edges between them. */
export function moduleGraph(files: string[] = sourceFiles()): {
  modules: string[];
  edges: ModuleEdge[];
} {
  const modules: string[] = [];
  const edges: ModuleEdge[] = [];
  for (const file of files.filter((f) => f.endsWith('.module.ts'))) {
    const found = moduleEdgesOf(fs.readFileSync(path.join(SRC, file), 'utf8'));
    modules.push(...found.modules);
    edges.push(...found.edges);
  }
  // An edge to a framework module (ConfigModule, PassportModule) cannot close a cycle here.
  const own = new Set(modules);
  return { modules: modules.sort(), edges: edges.filter((e) => own.has(e.to)) };
}

/**
 * Every elementary cycle, each written once, starting from its first name in
 * alphabetical order: `AModule -> BModule -> AModule`.
 */
export function cyclesOf(edges: Pick<ModuleEdge, 'from' | 'to'>[]): string[] {
  const next = new Map<string, string[]>();
  for (const { from, to } of edges) next.set(from, [...(next.get(from) ?? []), to]);
  const found = new Set<string>();
  const walk = (start: string, at: string, trail: string[]) => {
    for (const to of next.get(at) ?? []) {
      if (to === start) found.add([...trail, start].join(' -> '));
      // Only through later names: a cycle is reported from its smallest member alone.
      else if (to > start && !trail.includes(to)) walk(start, to, [...trail, to]);
    }
  };
  for (const start of [...next.keys()].sort()) walk(start, start, [start]);
  return [...found].sort();
}

import * as fs from 'fs';
import * as path from 'path';

/**
 * No log line carries a credential or a person's contact details.
 *
 * AGENTS.md rule 7 says so and review held it; nothing checked it. A logger
 * call that interpolates one of the names below fails here. Ids (a user id,
 * an order id, a service code, a wallet address) are not on the list: they
 * are how a line is tied to a row.
 *
 * This reads the source, so it holds for what is written at the call. A
 * value hidden in an object that is logged whole is what the second rule is
 * for: an object is serialised into a line only as a literal whose fields are
 * named at the call.
 */
const SRC = path.join(__dirname, '..', 'src');

const SENSITIVE =
  /\b(e-?mail|password|passwd|secret|api[-_]?key|token|authorization|cookie|signature|private[-_]?key|mnemonic|seed|stamp|phone|card[-_]?number|cvv|iban)\b/i;

/**
 * Interpolations that match a name above and are not what the name suggests.
 * `file: expression`, each read on 2026-12-25.
 */
const NOT_SENSITIVE = new Set([
  // The stablecoin of an invoice (USDT, USDC): the asset, not a credential.
  'adapters/crypto/crypto.adapter.ts: token',
  'workers/crypto-watcher.scheduler.ts: target.token',
]);

/**
 * Files that serialise something other than an object written out field by
 * field at the call, each read on 2026-12-25.
 */
const SERIALISED_BY_FIELD = new Set([
  // `{ ts, ...event }`: every caller passes an object literal of named fields.
  'assistant/assistant.service.ts',
  'assistant/actions/assistant-actions.service.ts',
  // Row counts by event class.
  'security-events/security-events.retention.ts',
]);

function sourceFiles(dir = SRC): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.ts$/.test(entry.name) && !/\.spec\.ts$/.test(entry.name) ? [full] : [];
  });
}

/** The text of every `logger.x(...)` / `console.x(...)` call, to its closing parenthesis. */
export function logCalls(text: string): string[] {
  const calls: string[] = [];
  const start = /\b(?:this\.)?(?:logger|console)\.(?:log|warn|error|debug|verbose|info)\(/g;
  for (let m = start.exec(text); m; m = start.exec(text)) {
    let depth = 1;
    let i = start.lastIndex;
    while (i < text.length && depth > 0) {
      if (text[i] === '(') depth += 1;
      else if (text[i] === ')') depth -= 1;
      i += 1;
    }
    calls.push(text.slice(m.index, i));
  }
  return calls;
}

/** What a call puts into its line from variables: `${...}` and bare arguments' names. */
export function interpolations(call: string): string[] {
  return [...call.matchAll(/\$\{([^}]*)\}/g)].map((m) => m[1]);
}

/**
 * Whether a call serialises a value as it came: anything but an object
 * literal that spreads no variable, where each field is named at the call.
 */
export function wholeObject(call: string): boolean {
  if (/util\.inspect|%[oOj]/.test(call)) return true;
  return [...call.matchAll(/JSON\.stringify\(\s*([\s\S]*)/g)].some(
    (m) => !m[1].startsWith('{') || /\.\.\.[A-Za-z_$]/.test(m[1]),
  );
}

describe('log hygiene', () => {
  const files = sourceFiles();
  const calls = files.flatMap((file) =>
    logCalls(fs.readFileSync(file, 'utf8')).map((call) => ({
      file: path.relative(SRC, file),
      call,
    })),
  );

  it('reads the tree it is about', () => {
    expect(files.length).toBeGreaterThan(250);
    expect(calls.length).toBeGreaterThan(300);
  });

  it('no log call interpolates a credential or contact details', () => {
    const found = calls.flatMap(({ file, call }) =>
      interpolations(call)
        .filter((expr) => SENSITIVE.test(expr) && !NOT_SENSITIVE.has(`${file}: ${expr.trim()}`))
        .map((expr) => `${file}: ${expr.trim()}`),
    );
    expect(found).toEqual([]);
  });

  it('every listed exception is still there', () => {
    const present = new Set(
      calls.flatMap(({ file, call }) => interpolations(call).map((e) => `${file}: ${e.trim()}`)),
    );
    expect([...NOT_SENSITIVE].filter((entry) => !present.has(entry))).toEqual([]);
  });

  it('what is serialised into a line is written out field by field at the call', () => {
    const found = calls
      .filter(({ file }) => !SERIALISED_BY_FIELD.has(file))
      .filter(({ call }) => wholeObject(call))
      .map(({ file, call }) => `${file}: ${call.replace(/\s+/g, ' ').slice(0, 140)}`);
    expect(found).toEqual([]);
  });

  it('sees such a call when there is one', () => {
    const text = [
      'this.logger.warn(`reset for ${user.email} (${fn(a, b)})`);',
      'logger.error("failed", JSON.stringify(payload));',
      'this.logger.log(`Order ${order.id} paid`);',
      'this.logger.debug(`key ${service.apiKey.slice(0, 4)}`);',
    ].join('\n');
    const all = logCalls(text);
    expect(all).toHaveLength(4);
    expect(all.filter((c) => interpolations(c).some((e) => SENSITIVE.test(e)))).toHaveLength(2);
    expect(all.filter(wholeObject)).toHaveLength(1);
    expect(wholeObject('logger.log(JSON.stringify({ event: "x", route }))')).toBe(false);
    expect(wholeObject('logger.log(JSON.stringify({ event: "x", ...body }))')).toBe(true);
    expect(wholeObject('logger.log("got %j", body)')).toBe(true);
    expect(wholeObject('logger.log(JSON.stringify({ a, ...(n ? { n } : {}) }))')).toBe(false);
  });
});

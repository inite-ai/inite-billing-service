/**
 * Counters, a histogram and gauges in the Prometheus text format (0.0.4),
 * without a client library: the format is a few lines per metric, and a
 * billing service takes a new dependency only when it has to.
 *
 * A label value is a name from a closed list (a route pattern, an event type,
 * a rail), never an id, an address or free text: `labelValue` bounds what a
 * caller passes, and a metric stops taking new label sets at
 * `MAX_SERIES` so a mistake cannot grow the process without limit.
 */
/** A value that is missing is written `unknown`. */
export type Labels = Record<string, string | undefined>;

/** How many label sets one metric keeps. Past it, new ones are counted under `overflow`. */
export const MAX_SERIES = 2_000;
const OVERFLOW = 'overflow';

/** A label value as it is written: short, printable, and never empty. */
export function labelValue(value: unknown, fallback = 'unknown'): string {
  if (typeof value !== 'string' || !value) return fallback;
  return value.length > 120 ? `${value.slice(0, 120)}...` : value;
}

const escapeValue = (value: string) =>
  value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
const escapeHelp = (value: string) => value.replace(/\\/g, '\\\\').replace(/\n/g, '\\n');

function render(names: readonly string[], values: readonly string[], extra = ''): string {
  const pairs = names.map((name, i) => `${name}="${escapeValue(values[i])}"`);
  if (extra) pairs.push(extra);
  return pairs.length ? `{${pairs.join(',')}}` : '';
}

/** Seconds, or a count, as Prometheus reads a number. */
function numberOf(value: number): string {
  if (Number.isNaN(value)) return 'NaN';
  if (!Number.isFinite(value)) return value > 0 ? '+Inf' : '-Inf';
  return String(value);
}

interface Metric {
  readonly name: string;
  lines(): Promise<string[]> | string[];
  reset(): void;
}

abstract class Labelled<T> {
  protected readonly series = new Map<string, { values: string[]; state: T }>();

  constructor(
    readonly name: string,
    readonly help: string,
    readonly labelNames: readonly string[],
  ) {}

  protected abstract empty(): T;

  protected stateOf(labels: Labels): T {
    let values = this.labelNames.map((name) => labelValue(labels[name]));
    let key = values.join('\u0000');
    let entry = this.series.get(key);
    if (!entry && this.series.size >= MAX_SERIES) {
      values = this.labelNames.map(() => OVERFLOW);
      key = values.join('\u0000');
      entry = this.series.get(key);
    }
    if (!entry) {
      entry = { values, state: this.empty() };
      this.series.set(key, entry);
    }
    return entry.state;
  }

  reset(): void {
    this.series.clear();
  }

  protected header(type: string): string[] {
    return [`# HELP ${this.name} ${escapeHelp(this.help)}`, `# TYPE ${this.name} ${type}`];
  }
}

export class Counter extends Labelled<{ value: number }> implements Metric {
  protected empty() {
    return { value: 0 };
  }

  inc(labels: Labels = {}, by = 1): void {
    if (!(by > 0)) return;
    this.stateOf(labels).value += by;
  }

  /** What a label set has counted so far (for tests and for nothing else). */
  value(labels: Labels = {}): number {
    return this.stateOf(labels).value;
  }

  lines(): string[] {
    const out = this.header('counter');
    for (const { values, state } of this.series.values()) {
      out.push(`${this.name}${render(this.labelNames, values)} ${numberOf(state.value)}`);
    }
    return out;
  }
}

export class Histogram
  extends Labelled<{ buckets: number[]; sum: number; count: number }>
  implements Metric
{
  constructor(
    name: string,
    help: string,
    labelNames: readonly string[],
    readonly buckets: readonly number[],
  ) {
    super(name, help, labelNames);
  }

  protected empty() {
    return { buckets: this.buckets.map(() => 0), sum: 0, count: 0 };
  }

  observe(labels: Labels, value: number): void {
    if (!Number.isFinite(value) || value < 0) return;
    const state = this.stateOf(labels);
    state.sum += value;
    state.count += 1;
    // Cumulative, as the format has it: a value is in every bucket it fits.
    this.buckets.forEach((le, i) => {
      if (value <= le) state.buckets[i] += 1;
    });
  }

  count(labels: Labels): number {
    return this.stateOf(labels).count;
  }

  lines(): string[] {
    const out = this.header('histogram');
    for (const { values, state } of this.series.values()) {
      this.buckets.forEach((le, i) => {
        const labels = render(this.labelNames, values, `le="${numberOf(le)}"`);
        out.push(`${this.name}_bucket${labels} ${state.buckets[i]}`);
      });
      out.push(`${this.name}_bucket${render(this.labelNames, values, 'le="+Inf"')} ${state.count}`);
      out.push(`${this.name}_sum${render(this.labelNames, values)} ${numberOf(state.sum)}`);
      out.push(`${this.name}_count${render(this.labelNames, values)} ${state.count}`);
    }
    return out;
  }
}

export interface GaugeSample {
  labels?: Labels;
  value: number;
}

/** A value read when the scrape asks for it. A read that fails writes no sample. */
export class Gauge implements Metric {
  constructor(
    readonly name: string,
    readonly help: string,
    readonly labelNames: readonly string[],
    private read: () => Promise<GaugeSample[]> | GaugeSample[],
  ) {}

  /** Replace where the value comes from (the scrape connects the backlog here). */
  from(read: () => Promise<GaugeSample[]> | GaugeSample[]): void {
    this.read = read;
  }

  reset(): void {}

  async lines(): Promise<string[]> {
    const out = [`# HELP ${this.name} ${escapeHelp(this.help)}`, `# TYPE ${this.name} gauge`];
    let samples: GaugeSample[] = [];
    try {
      samples = await this.read();
    } catch {
      return out;
    }
    for (const sample of samples) {
      const values = this.labelNames.map((name) => labelValue(sample.labels?.[name]));
      out.push(`${this.name}${render(this.labelNames, values)} ${numberOf(sample.value)}`);
    }
    return out;
  }
}

export const CONTENT_TYPE = 'text/plain; charset=utf-8; version=0.0.4';

export class Registry {
  private readonly metrics: Metric[] = [];

  register<M extends Metric>(metric: M): M {
    if (this.metrics.some((known) => known.name === metric.name)) {
      throw new Error(`metric ${metric.name} is registered twice`);
    }
    this.metrics.push(metric);
    return metric;
  }

  names(): string[] {
    return this.metrics.map((metric) => metric.name);
  }

  /** Counters and histograms back to zero (a test starts from nothing). */
  reset(): void {
    for (const metric of this.metrics) metric.reset();
  }

  async expose(): Promise<string> {
    const parts: string[] = [];
    for (const metric of this.metrics) parts.push(...(await metric.lines()));
    return `${parts.join('\n')}\n`;
  }
}

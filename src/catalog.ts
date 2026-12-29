import { once } from 'node:events';
import { z } from 'zod';
import { routerUrl, secret } from './config.js';
import type { Config } from './config.js';
import { failure, FixedError } from './errors.js';
import { log } from './runtime.js';

const model = z.object({ id: z.string(), mode: z.string().nullish() });
const namedModel = z.object({ id: z.string(), display_name: z.string().nullish(), description: z.string().nullish() });
type Model = z.infer<typeof model> & z.infer<typeof namedModel>;

// The longest one refresh may take. A caller's own deadline can only shorten it, never extend it.
const READ_MS = 30_000;
// After a failed read for a model call, calls go on unclassified for this long before the list is read again.
const RETRY_MS = 60_000;

// The router's model list: which models are plan models, and for the App Home picker their names and versions.
// Health and App Home share the last good list. Before the first successful refresh every model is unclassified,
// and a stored pick waits until it can be checked.
export class Catalog {
  private ids: readonly string[] | null = null;
  private names = new Map<string, Model>();
  private namesMissing: boolean | undefined;
  // Each listed model's mode, null for a listed model without one. A model missing here is unclassified.
  private modeOf = new Map<string, string | null>();
  private retryAt = 0;
  // Models whose last call failed for a sign-in or setup reason, until one of their calls answers (decision 0030:
  // a broken setup alerts, even while the next model answers). The health file lists them.
  private broken = new Set<string>();
  private loading: Promise<void> | undefined;

  // `modes` reads the router's list without the anthropic-version header: the one source of every model's `mode`.
  // `named`, only for the App Home picker, reads it with the header for display names and versions, never modes.
  constructor(private readonly modes: (signal: AbortSignal) => Promise<readonly Model[]>,
              private readonly named?: (signal: AbortSignal) => Promise<readonly Model[]>,
              private readonly readMs = READ_MS) {}

  private get picker(): boolean {
    return this.named !== undefined;
  }

  // Both reads finish before anything changes, so a failure of either keeps the last good state.
  async refresh(signal: AbortSignal): Promise<readonly string[]> {
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(this.readMs)]);
    const [rows, namedRows] = await Promise.all([this.modes(bounded), this.named?.(bounded) ?? []]);
    const named = namedRows.filter(({ description }) => description);
    if (this.picker) {
      const missing = !named.length;
      if (missing !== this.namesMissing) {
        if (missing) log.warn({ event: 'model_names_missing' });
        else if (this.namesMissing) log.info({ event: 'model_names_present' });
        this.namesMissing = missing;
      }
    }
    this.names = new Map(named.map((row) => [row.id, row]));
    // A model the headerless list leaves out is unclassified, whatever the named list says about it.
    this.modeOf = new Map(rows.map(({ id, mode }) => [id, mode ?? null]));
    this.ids = [...new Set((named.length ? named : this.picker ? namedRows : rows).map(({ id }) => id))].sort();
    return this.ids;
  }

  // What a model call reads before its first model. Calls that start together share one read: one each would spend the
  // router's request limit before the first model call. It throws only when the caller's own signal aborts: a failed or
  // stalled read logs model_list_failed and leaves every model unclassified, so configured API models still run.
  async load(signal: AbortSignal, event_id?: string): Promise<void> {
    signal.throwIfAborted();
    if (this.known || Date.now() < this.retryAt) return;
    // The shared read has only its own deadline, so one caller's abort does not end it for the others.
    const loading = this.loading ??= this.refresh(AbortSignal.timeout(this.readMs)).then(() => {}, (error: unknown) => {
      this.retryAt = Date.now() + RETRY_MS;
      log.warn({ event: 'model_list_failed', event_id, ...failure(error) });
    }).finally(() => { this.loading = undefined; });
    const done = new AbortController();
    try {
      await Promise.race([loading, once(signal, 'abort', { signal: done.signal }).catch(() => {})]);
    } finally {
      done.abort();
    }
    signal.throwIfAborted();
  }

  // 'plan', 'api', or null when the router's list has not named the model, so its mode is unknown. The router names
  // every subscription mode `<plan>-plan` (claude-plan, chatgpt-plan), so a new plan needs no change here.
  kind(model: string): 'plan' | 'api' | null {
    if (!this.modeOf.has(model)) return null;
    return this.modeOf.get(model)?.endsWith('-plan') ? 'plan' : 'api';
  }

  // Whether the router serves the model over /v1/responses (its row's mode is `responses`): OpenAI refuses tools with
  // reasoning on chat completions for such a model.
  responses(model: string): boolean {
    return this.modeOf.get(model) === 'responses';
  }

  // Whether a refresh has succeeded, so modes are known.
  get known(): boolean {
    return this.ids !== null;
  }

  setup(model: string, works: boolean): void {
    if (works) this.broken.delete(model);
    else this.broken.add(model);
  }

  get setupFailed(): string[] {
    return [...this.broken].sort();
  }

  // Whether display names are available; a catalog without a picker never needs them.
  get namesPresent(): boolean {
    return !this.picker || this.names.size > 0;
  }

  name(id: string) {
    return this.names.get(id)?.display_name || id;
  }

  version(id: string) {
    return this.names.get(id)?.description;
  }

  get size() {
    return this.ids?.length ?? 0;
  }

  // Only options that fit Slack's static_select can be picked or kept as a pick.
  get pickable(): readonly string[] | null {
    if (!this.picker || !this.ids) return null;
    return this.ids.filter((id) => this.name(id).length <= 75 && id.length <= 150).slice(0, 100);
  }
}

// Every caller reads the headerless list, which carries each model's mode. Only `serve` passes `picker`, and only
// with `model_picker` configured does it read the named list the App Home picker shows.
export function catalog(config: Config, picker = false): Catalog {
  const key = secret(config.router.key_env);
  const named = picker && !!config.model_picker;
  const modelList = z.object({ data: z.array(model) });
  const namedList = z.object({ data: z.array(namedModel) });
  // With the header the router adds names and versions; without it, the list carries each model's `mode`.
  const read = async (signal: AbortSignal, withNames: boolean): Promise<readonly Model[]> => {
    const response = await fetch(routerUrl(config, '/models'), { signal, redirect: 'error',
      headers: { authorization: `Bearer ${key}`, ...(withNames && { 'anthropic-version': '2023-06-01' }) } });
    if (!response.ok) throw new FixedError('router_models_failed', response);
    return (withNames ? namedList : modelList).parse(await response.json()).data;
  };
  return new Catalog((signal) => read(signal, false), named ? (signal) => read(signal, true) : undefined);
}

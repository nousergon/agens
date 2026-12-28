import { z } from 'zod';
import { secret } from './config.js';
import type { Config } from './config.js';
import { failure, FixedError } from './errors.js';
import { log } from './runtime.js';

const model = z.object({ id: z.string(), mode: z.string().nullish() });
const namedModel = model.extend({ display_name: z.string().nullish(), description: z.string().nullish() });
type Model = z.infer<typeof namedModel>;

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
  // Each listed model's mode, null for a listed model without one. A model missing here is unclassified.
  private modeOf = new Map<string, string | null>();
  private retryAt = 0;

  // `modes` is the router's list without the anthropic-version header, which carries each model's `mode`. It is read
  // when any row of the picker's named list lacks a mode, in the same refresh, so names and modes come from one moment.
  constructor(private readonly list: (signal: AbortSignal) => Promise<readonly Model[]>,
              private readonly picker = false,
              private readonly modes?: (signal: AbortSignal) => Promise<readonly Model[]>,
              private readonly readMs = READ_MS) {}

  // Both reads finish before anything changes, so a failure of either keeps the last good state.
  async refresh(signal: AbortSignal): Promise<readonly string[]> {
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(this.readMs)]);
    const rows = await this.list(bounded);
    const modeRows = this.modes && rows.some(({ mode }) => mode == null) ? await this.modes(bounded) : [];
    const named = this.picker ? rows.filter(({ description }) => description) : [];
    if (this.picker && !named.length) log.warn({ event: 'model_names_missing' });
    this.names = new Map(named.map((row) => [row.id, row]));
    // A mode the named list leaves out is filled from the headerless list, model by model.
    const modeOf = new Map<string, string | null>(modeRows.map(({ id, mode }) => [id, mode ?? null]));
    for (const { id, mode } of rows) if (mode != null || !modeOf.has(id)) modeOf.set(id, mode ?? null);
    this.modeOf = modeOf;
    this.ids = [...new Set((named.length ? named : rows).map(({ id }) => id))].sort();
    return this.ids;
  }

  // What a model call reads before its first model. It throws only when the caller's own signal aborts: a failed or
  // stalled read logs model_list_failed and leaves every model unclassified, so configured API models still run.
  async load(signal: AbortSignal, event_id?: string): Promise<void> {
    if (this.known || Date.now() < this.retryAt) return;
    try {
      await this.refresh(signal);
    } catch (error) {
      signal.throwIfAborted();
      this.retryAt = Date.now() + RETRY_MS;
      log.warn({ event: 'model_list_failed', event_id, ...failure(error) });
    }
  }

  // 'plan', 'api', or null when the router's list has not named the model, so its mode is unknown.
  kind(model: string): 'plan' | 'api' | null {
    if (!this.modeOf.has(model)) return null;
    return this.modeOf.get(model) === 'claude-plan' ? 'plan' : 'api';
  }

  // Whether a refresh has succeeded, so modes are known.
  get known(): boolean {
    return this.ids !== null;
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
    const response = await fetch(`${config.router.base_url}/models`, { signal, redirect: 'error',
      headers: { authorization: `Bearer ${key}`, ...(withNames && { 'anthropic-version': '2023-06-01' }) } });
    if (!response.ok) throw new FixedError('router_models_failed', response);
    return (withNames ? namedList : modelList).parse(await response.json()).data;
  };
  return new Catalog((signal) => read(signal, named), named, named ? (signal) => read(signal, false) : undefined);
}

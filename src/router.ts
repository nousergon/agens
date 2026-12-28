import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { APICallError, generateText, isStepCount } from 'ai';
import { z } from 'zod';
import { secret } from './config.js';
import type { Config } from './config.js';
import type { Toolbox } from './bash.js';
import { failure, FixedError, ModelError } from './errors.js';
import { planReply } from './plan.js';
import { log } from './runtime.js';

type RouterHeaders = Record<string, string>;

export type Turn = { role: 'user' | 'assistant'; content: string };

export type Router = (turns: readonly Turn[], signal: AbortSignal, event_id?: string, requester?: string) => Promise<{
  reply: string | null;
  served: string | null;
  headers?: RouterHeaders;
  steps?: number;
  // The first model in the chain that failed and its code, set only when a later model answered.
  fallback?: Fallback | null;
}>;

// The failures that move on to the next model; a 400 (model_invalid) is not one of them.
const movesOn = ['model_limit', 'model_credit', 'model_down', 'model_setup', 'model_requester_refused'] as const;
export type MovedOn = typeof movesOn[number];
export type Fallback = { from: string; error: MovedOn };
const moved = (code: ModelError['message']): code is MovedOn => (movesOn as readonly string[]).includes(code);

function routerHeaders(headers: Record<string, string> | undefined): RouterHeaders {
  const picked: RouterHeaders = {};
  for (const name of ['x-litellm-attempted-fallbacks', 'x-litellm-model-id']) {
    const value = headers?.[name];
    if (value != null) picked[name] = value;
  }
  return picked;
}

const model = z.object({ id: z.string(), mode: z.string().nullish() });
const namedModel = model.extend({ display_name: z.string().nullish(), description: z.string().nullish() });
type Model = z.infer<typeof namedModel>;

const routerErrors = new Map<number, ModelError['message']>([
  [429, 'model_limit'], [402, 'model_credit'], [503, 'model_down'],
  [401, 'model_setup'], [403, 'model_setup'], [400, 'model_invalid'],
]);

// A limit, credit, availability, sign-in or setup failure (401, 403) moves on to the next model: another model may sit
// on another account or key. A 400 is the request itself, which the next model would refuse too, so it stops the turn.
// Any other 5xx is the router or its upstream failing: the model is down for this call (decision 0030), so the next
// model is tried rather than the turn ending on a router that maps its errors less finely.
function httpError(status: number | undefined): ModelError['message'] | undefined {
  return routerErrors.get(status ?? 0) ?? (status !== undefined && status >= 500 && status < 600 ? 'model_down' : undefined);
}

// Health and App Home share the last good list. Before the first successful refresh the
// list is unknown, so a stored pick waits until it can be checked.
export class Catalog {
  private ids: readonly string[] | null = null;
  private names = new Map<string, Model>();
  // Each listed model's mode, null for a listed model without one. A model missing here is unclassified.
  private modeOf = new Map<string, string | null>();

  // `modes` is the router's list without the anthropic-version header, which carries each model's `mode`. It is read
  // when any row of the picker's named list lacks a mode, in the same refresh, so names and modes come from one moment.
  constructor(private readonly list: (signal: AbortSignal) => Promise<readonly Model[]>,
              private readonly picker = true,
              private readonly modes?: (signal: AbortSignal) => Promise<readonly Model[]>) {}

  // Both reads finish before anything changes, so a failure of either keeps the last good state.
  async refresh(signal: AbortSignal): Promise<readonly string[]> {
    const rows = await this.list(signal);
    const modeRows = this.modes && rows.some(({ mode }) => mode == null) ? await this.modes(signal) : [];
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

export function catalog(config: Config): Catalog {
  const key = secret(config.router.key_env);
  const picker = !!config.model_picker;
  const modelList = z.object({ data: z.array(model) });
  const namedList = z.object({ data: z.array(namedModel) });
  // With the header the router adds names and versions; without it, the list carries each model's `mode`.
  const read = async (signal: AbortSignal, named: boolean): Promise<readonly Model[]> => {
    const response = await fetch(`${config.router.base_url}/models`, { signal, redirect: 'error',
      headers: { authorization: `Bearer ${key}`, ...(named && { 'anthropic-version': '2023-06-01' }) } });
    if (!response.ok) {
      const code = httpError(response.status);
      throw code ? new ModelError(code, response) : new FixedError('router_models_failed', response);
    }
    return (named ? namedList : modelList).parse(await response.json()).data;
  };
  return new Catalog((signal) => read(signal, picker), picker, picker ? (signal) => read(signal, false) : undefined);
}

// What a router reads for the App Home pick. A pick covers conversations only: a job or a script runs on
// `router.models`, so neither the pick nor the router's list reaches it, and it never clears a stored pick.
export function pickFor(conversation: boolean, pick: (listed: readonly string[] | null) => string | null,
                        inventory: Pick<Catalog, 'pickable'>) {
  return conversation
    ? { pick, pickable: () => inventory.pickable }
    : { pick: () => null, pickable: () => null };
}

// A confirmed pick leads and the rest of the configured list stays as fallbacks.
export function models(config: Config, pick: string | null, pickable: readonly string[] | null) {
  if (pick === null || !config.model_picker || !pickable?.includes(pick)) {
    return { chain: config.router.models, source: 'config' as const };
  }
  return { chain: [pick, ...config.router.models.filter((model) => model !== pick)], source: 'pick' as const };
}

// Model selection is local. Both transports attempt one model and report the same failures.
export function router(config: Config, role: string, pick: (listed: readonly string[] | null) => string | null = () => null,
                       pickable: () => readonly string[] | null = () => null, toolbox?: Toolbox,
                       context: () => string = () => '', inventory = catalog(config)): Router {
  const key = secret(config.router.key_env);
  const provider = createOpenAICompatible({ name: 'router', baseURL: config.router.base_url, apiKey: key });
  return async (turns, signal, event_id, requester) => {
    // Configured API models do not wait on the list: a failed read leaves every model unclassified, and an
    // unclassified model runs on the API for anyone a plan may serve and is refused to anyone else.
    if (!inventory.known) {
      await inventory.refresh(signal).catch((error: unknown) => {
        signal.throwIfAborted();
        log.warn({ event: 'model_list_failed', event_id, ...failure(error) });
      });
    }
    const listed = pickable();
    const { chain } = models(config, pick(listed), listed);
    const shared = context();
    const tools = toolbox?.tools(event_id);
    let fallback: Fallback | null = null;
    let everyDown = true;
    for (const [index, model] of chain.entries()) {
      signal.throwIfAborted();
      try {
        const kind = inventory.kind(model);
        // Only the listed users' own requests run on a plan, or on a model that may be one; anyone else's goes on.
        if (kind !== 'api' && requester !== undefined && !config.users.includes(requester)) {
          throw new ModelError('model_requester_refused');
        }
        if (kind === 'plan') {
          return { ...await planReply({ model, baseUrl: config.router.base_url, key, turns, signal,
            system: shared ? role + '\n\n' + shared : role,
            ...(tools && toolbox ? { tools, maxSteps: toolbox.max_steps } : {}) }), fallback };
        }
        const result = await generateText({
          model: provider(model),
          system: shared ? [{ role: 'system', content: role }, { role: 'system', content: shared }] : role,
          messages: turns.map(({ role, content }) => ({ role, content })),
          ...(toolbox && tools ? { tools, stopWhen: isStepCount(toolbox.max_steps) } : {}),
          abortSignal: signal,
          maxRetries: 0,
          telemetry: { isEnabled: false },
          onWarning: () => {},
        });
        if (toolbox && result.finishReason === 'tool-calls') throw new FixedError('tool_step_limit');
        return {
          reply: result.text.trim() || null,
          served: result.response.modelId || null,
          headers: routerHeaders(result.response.headers),
          steps: result.steps.length,
          fallback,
        };
      } catch (error) {
        signal.throwIfAborted();
        // A router before its fixed statuses says a spent budget as 422 budget_exceeded; it is the same class as 402.
        // Only an unmapped status carries it, so a 400 still stops and a 401 or 403 still raises the setup alarm.
        const spent = APICallError.isInstance(error) && error.statusCode === 422
          && (error.data as { error?: { type?: unknown } } | undefined)?.error?.type === 'budget_exceeded';
        const code = APICallError.isInstance(error) ? (spent ? 'model_credit' : httpError(error.statusCode)) : undefined;
        const problem = code ? new ModelError(code, error) : error;
        if (!(problem instanceof ModelError)) throw problem;
        const failed = problem.message;
        everyDown &&= failed === 'model_down';
        const next = index + 1 < chain.length && moved(failed);
        // A sign-in or setup failure needs the operator whether or not another model answers, so it logs at error.
        if (failed === 'model_setup') {
          log.error({ event: 'model_setup_failed', event_id, model, next });
        } else if (next || failed === 'model_credit') {
          log.warn({ event: 'model_failed', event_id, model, error: failed, next });
        }
        if (!next || !moved(failed)) {
          // A model that failed for another reason earlier would fail, and alarm, again in a retry of the turn.
          problem.retry &&= everyDown;
          throw problem;
        }
        fallback ??= { from: model, error: failed };
      }
    }
    throw new ModelError('model_setup');
  };
}

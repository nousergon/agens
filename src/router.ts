import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { generateText, isStepCount } from 'ai';
import { z } from 'zod';
import { secret } from './config.js';
import type { Config } from './config.js';
import type { Toolbox } from './bash.js';
import { FixedError } from './errors.js';
import { log } from './runtime.js';
import { isPlanModel, planReply } from './plan.js';

type RouterHeaders = Record<string, string>;

export type Turn = { role: 'user' | 'assistant'; content: string };

export type Router = (turns: readonly Turn[], signal: AbortSignal, event_id?: string) => Promise<{
  reply: string | null;
  served: string | null;
  headers?: RouterHeaders;
  steps?: number;
}>;

function routerHeaders(headers: Record<string, string> | undefined): RouterHeaders {
  const picked: RouterHeaders = {};
  for (const name of ['x-litellm-attempted-fallbacks', 'x-litellm-model-id']) {
    const value = headers?.[name];
    if (value != null) picked[name] = value;
  }
  return picked;
}

const model = z.object({ id: z.string() });
const namedModel = model.extend({ display_name: z.string().nullish(), description: z.string().nullish() });
type Model = z.infer<typeof namedModel>;

// Health and App Home share the last good list. Before the first successful refresh the
// list is unknown, so a stored pick waits until it can be checked.
export class Catalog {
  private ids: readonly string[] | null = null;
  private names = new Map<string, Model>();

  constructor(private readonly list: (signal: AbortSignal) => Promise<readonly Model[]>,
              private readonly picker = true) {}

  async refresh(signal: AbortSignal): Promise<readonly string[]> {
    const rows = await this.list(signal);
    const named = this.picker ? rows.filter(({ description }) => description) : [];
    if (this.picker && !named.length) log.warn({ event: 'model_names_missing' });
    this.names = new Map(named.map((row) => [row.id, row]));
    this.ids = [...new Set((named.length ? named : rows).map(({ id }) => id))].sort();
    return this.ids;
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
  const modelList = z.object({ data: z.array(picker ? namedModel : model) });
  return new Catalog(async (signal) => {
    const response = await fetch(`${config.router.base_url}/models`, { signal, redirect: 'error',
      headers: { authorization: `Bearer ${key}`, ...(picker && { 'anthropic-version': '2023-06-01' }) } });
    if (!response.ok) throw new FixedError('router_models_failed', response);
    return modelList.parse(await response.json()).data;
  }, picker);
}

// A confirmed pick leads and the rest of the configured list stays as fallbacks.
export function models(config: Config, pick: string | null, pickable: readonly string[] | null) {
  if (pick === null || !config.model_picker || !pickable?.includes(pick)) {
    return { chain: config.router.models, source: 'config' as const };
  }
  return { chain: [pick, ...config.router.models.filter((model) => model !== pick)], source: 'pick' as const };
}

// No SDK telemetry, retries or warning output: a warning can carry request data, and the router
// owns retries through its fallbacks.
export function router(config: Config, role: string, pick: (listed: readonly string[] | null) => string | null = () => null,
                       pickable: () => readonly string[] | null = () => null, toolbox?: Toolbox,
                       context: () => string = () => ''): Router {
  const provider = createOpenAICompatible({ name: 'router', baseURL: config.router.base_url,
    apiKey: secret(config.router.key_env) });
  return async (turns, signal, event_id) => {
    const listed = pickable();
    const { chain } = models(config, pick(listed), listed);
    const shared = context();
    const callRouter = async (model: string, fallbacks: readonly string[]) => {
      const result = await generateText({
        model: provider(model),
        // The shared notes are read for each request and sent as their own system message after the role, so the role's
        // prefix still caches and this data stays apart from the role's instructions.
        system: shared ? [{ role: 'system', content: role }, { role: 'system', content: shared }] : role,
        messages: turns.map(({ role, content }) => ({ role, content })),
        ...(toolbox ? { tools: toolbox.tools(event_id), stopWhen: isStepCount(toolbox.max_steps) } : {}),
        providerOptions: { router: { fallbacks } },
        abortSignal: signal,
        maxRetries: 0,
        telemetry: { isEnabled: false },
        onWarning: () => {},
      });
      // The loop stopped at max_steps while the model still wanted a tool: there is no reply to send.
      if (toolbox && result.finishReason === 'tool-calls') throw new FixedError('tool_step_limit');
      return {
        reply: result.text.trim() || null,
        served: result.response.modelId || null,
        headers: routerHeaders(result.response.headers),
        steps: result.steps.length,
      };
    };
    if (!chain.some(isPlanModel)) {
      const [model, ...fallbacks] = chain;
      return callRouter(model!, fallbacks);
    }
    let lastError: unknown = new FixedError('model_setup');
    for (const [index, model] of chain.entries()) {
      if (isPlanModel(model)) {
        try {
          const result = await planReply(config, model, shared ? `${role}\n\n${shared}` : role, turns, signal);
          return result;
        } catch (error) {
          if (error instanceof FixedError && error.message === 'model_setup') {
            lastError = error;
            continue;
          }
          throw error;
        }
      }
      const fallbacks = chain.slice(index + 1).filter((id) => !isPlanModel(id));
      return callRouter(model, fallbacks);
    }
    throw lastError;
  };
}

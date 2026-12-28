import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { generateText, isStepCount } from 'ai';
import { z } from 'zod';
import { secret } from './config.js';
import type { Config } from './config.js';
import type { Toolbox } from './bash.js';
import { FixedError } from './errors.js';
import { CLAUDE_CODE, planEnv, planReply, PlanUnavailable } from './plan.js';
import { log } from './runtime.js';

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

// An entry may name the program that answers it; without one the router answers it on this API.
const modelList = z.object({ data: z.array(z.object({ id: z.string(), engine: z.string().optional() })) });
type Listed = { id: string; engine?: string | undefined };

// The router's own model list for this key, less the ids model_picker.hide matches. It is read
// when health beats and when the Home tab opens; a failed read keeps the last good list. Before
// the first good read nothing is known to be pickable.
export class Catalog {
  private ids: readonly string[] | null = null;
  private engines = new Map<string, string>();
  private readonly hide: RegExp[];

  constructor(private readonly list: (signal: AbortSignal) => Promise<readonly Listed[]>, hide: readonly string[] = []) {
    this.hide = hide.map((pattern) => new RegExp(`^(?:${pattern})$`));
  }

  async refresh(signal: AbortSignal): Promise<readonly string[]> {
    const listed = await this.list(signal);
    this.engines = new Map(listed.flatMap(({ id, engine }) => engine ? [[id, engine] as const] : []));
    const ids = listed.map(({ id }) => id).filter((id) => !this.hide.some((pattern) => pattern.test(id)));
    this.ids = [...new Set(ids)].sort();
    return this.ids;
  }

  // The program that answers this model, from the last good list; undefined is the router's own API.
  engine(id: string): string | undefined {
    return this.engines.get(id);
  }

  get pickable(): readonly string[] | null {
    return this.ids;
  }
}

export function catalog(config: Config): Catalog {
  const key = secret(config.router.key_env);
  return new Catalog(async (signal) => {
    const response = await fetch(`${config.router.base_url}/models`, { signal, redirect: 'error',
      headers: { authorization: `Bearer ${key}` } });
    if (!response.ok) throw new FixedError('router_models_failed', response);
    return modelList.parse(await response.json()).data;
  }, config.model_picker?.hide);
}

// The picked model leads and the rest of the configured list stays as fallbacks. A pick the router
// no longer lists is ignored, so the config order applies; so is any pick while the list is unknown.
export function models(config: Config, pick: string | null, pickable: readonly string[] | null) {
  if (pick === null || !config.model_picker || !pickable?.includes(pick)) {
    return { chain: config.router.models, source: 'config' as const };
  }
  return { chain: [pick, ...config.router.models.filter((model) => model !== pick)], source: 'pick' as const };
}

// No SDK telemetry, retries or warning output: a warning can carry request data, and the router
// owns retries through its fallbacks.
export function router(config: Config, role: string, pick: () => string | null = () => null,
                       pickable: () => readonly string[] | null = () => null, toolbox?: Toolbox,
                       context: () => string = () => '', engine: (id: string) => string | undefined = () => undefined): Router {
  const key = secret(config.router.key_env);
  const provider = createOpenAICompatible({ name: 'router', baseURL: config.router.base_url, apiKey: key });
  return async (turns, signal, event_id) => {
    const picked = pick();
    const listed = pickable();
    const { chain, source } = models(config, picked, listed);
    if (picked !== null && listed !== null && source === 'config') log.warn({ event: 'model_pick_stale' });
    const shared = context();
    // Models answered by Claude Code come first while they lead the list. A plan limit or a refused sign-in moves on to
    // the next model in the same list; the router's own fallbacks then cover the rest.
    let at = 0;
    for (; at < chain.length && engine(chain[at]!) === CLAUDE_CODE; at += 1) {
      const model = chain[at]!;
      try {
        return await planReply({ model, system: shared ? `${role}\n\n${shared}` : role, turns, signal,
          env: (home) => planEnv(home, config.router.base_url, key), tools: toolbox?.tools(event_id),
          max_steps: toolbox?.max_steps });
      } catch (error) {
        if (!(error instanceof PlanUnavailable) || at === chain.length - 1) throw error;
        log.warn({ event: 'model_fallback', event_id, model, reason: error.message });
      }
    }
    const [model, ...rest] = chain.slice(at);
    const fallbacks = rest.filter((id) => engine(id) !== CLAUDE_CODE);
    const result = await generateText({
      model: provider(model!),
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
}

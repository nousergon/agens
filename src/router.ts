import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { generateText, isStepCount } from 'ai';
import type { ToolExecutionEndEvent } from 'ai';
import { z } from 'zod';
import { secret } from './config.js';
import type { Config } from './config.js';
import { FixedError, failure } from './errors.js';
import { log } from './runtime.js';
import type { Toolbox } from './tools.js';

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

const modelList = z.object({ data: z.array(z.object({ id: z.string() })) });

// One line per tool call: never its arguments or its result, which are untrusted data.
function toolCall(event_id: string | undefined) {
  return ({ toolCall: call, toolOutput: output, toolExecutionMs }: ToolExecutionEndEvent) => {
    const returned = output.type === 'tool-result' && (output.output as { isError?: unknown } | null)?.isError === true;
    const error = output.type === 'tool-error' ? failure(new FixedError('tool_call_failed', output.error))
      : returned ? { error: 'tool_returned_error' } : {};
    log.info({ event: 'tool_call', event_id, tool: call.toolName, outcome: 'error' in error ? 'error' : 'ok',
      ms: Math.round(toolExecutionMs), ...error });
  };
}

// The router's own model list for this key, less the ids model_picker.hide matches. It is read
// when health beats and when the Home tab opens; a failed read keeps the last good list. Before
// the first good read nothing is known to be pickable.
export class Catalog {
  private ids: readonly string[] | null = null;
  private readonly hide: RegExp[];

  constructor(private readonly list: (signal: AbortSignal) => Promise<readonly string[]>, hide: readonly string[] = []) {
    this.hide = hide.map((pattern) => new RegExp(`^(?:${pattern})$`));
  }

  async refresh(signal: AbortSignal): Promise<readonly string[]> {
    const ids = (await this.list(signal)).filter((id) => !this.hide.some((pattern) => pattern.test(id)));
    this.ids = [...new Set(ids)].sort();
    return this.ids;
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
    return modelList.parse(await response.json()).data.map(({ id }) => id);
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
                       pickable: () => readonly string[] | null = () => null, toolbox?: Toolbox): Router {
  const provider = createOpenAICompatible({ name: 'router', baseURL: config.router.base_url,
    apiKey: secret(config.router.key_env) });
  return async (turns, signal, event_id) => {
    const picked = pick();
    const listed = pickable();
    const { chain: [model, ...fallbacks], source } = models(config, picked, listed);
    if (picked !== null && listed !== null && source === 'config') log.warn({ event: 'model_pick_stale' });
    const result = await generateText({
      model: provider(model!),
      system: role,
      messages: turns.map(({ role, content }) => ({ role, content })),
      ...(toolbox ? { tools: toolbox.tools, stopWhen: isStepCount(toolbox.max_steps) } : {}),
      providerOptions: { router: { fallbacks } },
      abortSignal: signal,
      maxRetries: 0,
      telemetry: { isEnabled: false },
      onWarning: () => {},
      onToolExecutionEnd: toolCall(event_id),
    });
    return {
      reply: result.text.trim() || null,
      served: result.response.modelId || null,
      headers: routerHeaders(result.response.headers),
      steps: result.steps.length,
    };
  };
}

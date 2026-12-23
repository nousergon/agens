import OpenAI from 'openai';
import { secret } from './config.js';
import type { Config } from './config.js';
import { log } from './runtime.js';
import type { ChatCompletionCreateParamsNonStreaming } from 'openai/resources/chat/completions';

type RouterHeaders = Record<string, string>;

export type Turn = { role: 'user' | 'assistant'; content: string };

export type Router = (turns: readonly Turn[], signal: AbortSignal) => Promise<{
  reply: string | null;
  served: string | null;
  headers?: RouterHeaders;
}>;

function routerHeaders(headers: Headers | undefined): RouterHeaders {
  const picked: RouterHeaders = {};
  for (const name of ['x-litellm-attempted-fallbacks', 'x-litellm-model-id']) {
    const value = headers?.get(name);
    if (value != null) picked[name] = value;
  }
  return picked;
}

// The SDK's own logger is off: its lines can carry request data. Failures are logged by the runtime.
function client(config: Config['router']): OpenAI {
  return new OpenAI({ baseURL: config.base_url, apiKey: secret(config.key_env), maxRetries: 0,
    logLevel: 'off' });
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
  const api = client(config.router);
  return new Catalog(async (signal) => {
    const ids: string[] = [];
    for await (const model of api.models.list({ signal })) ids.push(model.id);
    return ids;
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

export function router(config: Config, role: string, pick: () => string | null = () => null,
                       pickable: () => readonly string[] | null = () => null): Router {
  const api = client(config.router);
  return async (turns, signal) => {
    const picked = pick();
    const listed = pickable();
    const { chain: [model, ...fallbacks], source } = models(config, picked, listed);
    if (picked !== null && listed !== null && source === 'config') log.warn({ event: 'model_pick_stale' });
    const body: ChatCompletionCreateParamsNonStreaming & { fallbacks: string[] } = {
      model,
      fallbacks,
      messages: [
        { role: 'system', content: role },
        ...turns.map(({ role, content }) => ({ role, content })),
      ],
    };
    const { data, response } = await api.chat.completions.create(body, { signal }).withResponse();
    return {
      reply: data.choices[0]?.message.content?.trim() || null,
      served: data.model ?? null,
      headers: routerHeaders(response.headers),
    };
  };
}

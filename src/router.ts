import OpenAI from 'openai';
import { secret } from './config.js';
import type { Config } from './config.js';
import { log } from './runtime.js';
import type { ChatCompletionCreateParamsNonStreaming } from 'openai/resources/chat/completions';

type RouterHeaders = Record<string, string>;

export type Router = (text: string, signal: AbortSignal) => Promise<{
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

// Listing models proves the router answers this key without spending a completion.
export function probe(config: Config['router']) {
  const api = client(config);
  return (signal: AbortSignal) => api.models.list({ signal });
}

// The picked model leads and the rest of the configured list stays as fallbacks. A pick that is no
// longer pickable is ignored, so the config order applies.
export function models(config: Config, pick: string | null) {
  if (pick === null || !config.model_picker?.models.includes(pick)) {
    return { chain: config.router.models, source: 'config' as const };
  }
  return { chain: [pick, ...config.router.models.filter((model) => model !== pick)], source: 'pick' as const };
}

export function router(config: Config, role: string, pick: () => string | null = () => null): Router {
  const api = client(config.router);
  return async (text, signal) => {
    const picked = pick();
    const { chain: [model, ...fallbacks], source } = models(config, picked);
    if (picked !== null && source === 'config') log.warn({ event: 'model_pick_stale' });
    const body: ChatCompletionCreateParamsNonStreaming & { fallbacks: string[] } = {
      model,
      fallbacks,
      messages: [
        { role: 'system', content: role },
        { role: 'user', content: text },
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

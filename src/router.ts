import OpenAI from 'openai';
import { secret } from './config.js';
import type { Config } from './config.js';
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

// Listing models proves the router answers this key without spending a completion.
export function probe(config: Config['router']) {
  const api = client(config);
  return (signal: AbortSignal) => api.models.list({ signal });
}

export function router(config: Config['router'], role: string): Router {
  const api = client(config);
  const [model, ...fallbacks] = config.models;
  return async (turns, signal) => {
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

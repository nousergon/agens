import OpenAI from 'openai';
import { secret } from './config.js';
import type { Config } from './config.js';
import type { ChatCompletionCreateParamsNonStreaming } from 'openai/resources/chat/completions';

type RouterHeaders = Record<string, string>;

export type Router = (text: string, signal: AbortSignal) => Promise<{
  reply: string | null;
  served: string | null;
  headers?: RouterHeaders;
}>;

export function routerHeaders(headers: Headers | undefined): RouterHeaders {
  const picked: RouterHeaders = {};
  for (const name of ['x-litellm-attempted-fallbacks', 'x-litellm-model-id']) {
    const value = headers?.get(name);
    if (value != null) picked[name] = value;
  }
  return picked;
}

export function router(config: Config['router'], role: string): Router {
  const client = new OpenAI({ baseURL: config.base_url, apiKey: secret(config.key_env), maxRetries: 0 });
  const [model, ...fallbacks] = config.models;
  return async (text, signal) => {
    const body: ChatCompletionCreateParamsNonStreaming & { fallbacks: string[] } = {
      model,
      fallbacks,
      messages: [
        { role: 'system', content: role },
        { role: 'user', content: text },
      ],
    };
    const { data, response } = await client.chat.completions.create(body, { signal }).withResponse();
    return {
      reply: data.choices[0]?.message.content?.trim() || null,
      served: data.model ?? null,
      headers: routerHeaders(response.headers),
    };
  };
}

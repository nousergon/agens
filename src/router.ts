import OpenAI from 'openai';
import { secret } from './config.js';
import type { Config } from './config.js';

const replyStyle = [
  'Reply directly in a few short sentences of plain Slack prose. Keep under 150 words.',
  'Paraphrase background material. Avoid headings, long quotes, labels, citations and unverified tags.',
  'State plainly when you do not have the requested information. Never invent facts or claim external actions.',
].join(' ');

export function router(config: Config['router'], role: string) {
  const client = new OpenAI({ baseURL: config.base_url, apiKey: secret(config.key_env), maxRetries: 0 });
  return async (text: string, signal: AbortSignal) => {
    const response = await client.chat.completions.create({
      model: config.model_group,
      messages: [
        { role: 'system', content: role + '\n\n' + replyStyle },
        { role: 'user', content: text },
      ],
    }, { signal });
    return { reply: response.choices[0]?.message.content?.trim() || null, served: response.model?.trim() || null };
  };
}

export type Router = ReturnType<typeof router>;

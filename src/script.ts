import { constants, appendFileSync, closeSync, openSync, writeFileSync } from 'node:fs';
import { z } from 'zod';
import { readJson } from './config.js';
import type { Config } from './config.js';
import { slackEscape, slackReply } from './events.js';
import type { Send, Runtime } from './runtime.js';
import type { Result } from './state.js';

const eventsSchema = z.array(z.object({
  event_id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  kind: z.enum(['dm', 'mention']),
  text: z.string().trim().min(1),
})).min(1).max(20).refine((events) => new Set(events.map((event) => event.event_id)).size === events.length);
type ScriptEvent = z.infer<typeof eventsSchema>[number];

function envelope(config: Config, event: ScriptEvent) {
  const [user] = config.users;
  const dm = event.kind === 'dm';
  return {
    team_id: config.workspace,
    api_app_id: config.app,
    event_id: event.event_id,
    event: {
      type: dm ? 'message' : 'app_mention',
      user,
      channel: dm ? 'D' + user : config.channels[0],
      channel_type: dm ? 'im' : undefined,
      // A script event stands in for Slack, so its raw text is escaped the way Slack sends it.
      text: dm ? slackEscape(event.text) : `<@${config.bot_user}> ${slackEscape(event.text)}`,
      ts: (Date.now() / 1000).toFixed(6),
    },
  };
}

export function outbox(path: string): Send {
  return async (event, reply) => {
    const fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
    try {
      appendFileSync(fd, JSON.stringify(slackReply(event, reply)) + '\n');
    } finally {
      closeSync(fd);
    }
  };
}

export async function script(runtime: Runtime, config: Config, eventsPath: string, resultsPath: string, seconds: number) {
  const events = eventsSchema.parse(readJson(eventsPath));
  if (events.some((event) => event.kind === 'mention') && config.channels.length === 0) {
    throw new Error('script_requires_channel');
  }
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 1800) throw new Error('invalid_deadline');

  const signal = AbortSignal.timeout(Math.ceil(seconds * 1000));
  const results = await Promise.all(events.map(async (event): Promise<Result> =>
    await runtime.receive(envelope(config, event), signal) ?? {
      event_id: event.event_id, kind: event.kind, status: signal.aborted ? 'unfinished' : 'failed',
      reply: null, seconds: null, served: null, error: signal.aborted ? 'deadline' : 'not_admitted',
    },
  ));
  writeFileSync(resultsPath, JSON.stringify(results) + '\n', { mode: 0o600 });
}

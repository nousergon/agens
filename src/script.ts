import { constants, appendFileSync, closeSync, openSync, writeFileSync } from 'node:fs';
import { z } from 'zod';
import { readJson } from './config.js';
import type { Config } from './config.js';
import { FixedError } from './errors.js';
import { slackReply } from './events.js';
import type { Outcome, Send, Runtime } from './runtime.js';

const eventsSchema = z.array(z.object({
  event_id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
  kind: z.enum(['dm', 'mention']),
  text: z.string().trim().min(1),
})).min(1).max(20).refine((events) => new Set(events.map((event) => event.event_id)).size === events.length);
type ScriptEvent = z.infer<typeof eventsSchema>[number];

// Events answered at the same time. People ask one or two things at once; a whole script at once is a burst that a
// router's rate limit refuses, and the refusals would read as failed replies.
const AT_ONCE = 2;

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
      text: dm ? event.text : `<@${config.bot_user}> ${event.text}`,
      ts: (Date.now() / 1000).toFixed(6),
    },
  };
}

export function outbox(path: string): Send {
  return async (event, reply, dated) => {
    const fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
    try {
      appendFileSync(fd, JSON.stringify(slackReply(event, reply, dated)) + '\n');
    } finally {
      closeSync(fd);
    }
  };
}

export async function script(runtime: Runtime, config: Config, eventsPath: string, resultsPath: string, seconds: number) {
  const events = eventsSchema.parse(readJson(eventsPath));
  if (events.some((event) => event.kind === 'mention') && config.channels.length === 0) {
    throw new FixedError('script_requires_channel');
  }
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 1800) throw new FixedError('invalid_deadline');

  const signal = AbortSignal.timeout(Math.ceil(seconds * 1000));
  const results: Outcome[] = [];
  const receive = async ([index, event]: [number, ScriptEvent]) => {
    results[index] = await runtime.receive(envelope(config, event), signal, ['script', event.event_id]) ?? {
      event_id: event.event_id, kind: event.kind, status: signal.aborted ? 'unfinished' : 'failed',
      reply: null, seconds: null, served: null, error: signal.aborted ? 'deadline' : 'not_admitted', steps: null,
    };
  };
  const queue = events.entries();
  // Let the first event prime the provider's prompt cache before starting the parallel workers.
  const first = queue.next();
  if (!first.done) await receive(first.value);
  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    for (const entry of queue) await receive(entry);
  }));
  const fields = ['event_id', 'kind', 'status', 'reply', 'seconds', 'served', 'error', 'steps'];
  writeFileSync(resultsPath, JSON.stringify(results, fields) + '\n', { mode: 0o600 });
}

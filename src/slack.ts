import { App, LogLevel, SocketModeReceiver } from '@slack/bolt';
import { slackTokens } from './config.js';
import type { Config } from './config.js';
import { slackReply } from './events.js';
import { FixedError } from './errors.js';
import type { Code } from './errors.js';
import { log } from './runtime.js';
import type { History, Runtime, Send } from './runtime.js';
import type { Turn } from './router.js';

// Bolt and its receiver log only a fixed event name, never SDK text that may carry payloads.
const logger = {
  getLevel: () => LogLevel.ERROR,
  setLevel: () => {},
  setName: () => {},
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => log.error({ event: 'slack_sdk_error' }),
};

// SDK errors can hold the request config, headers and body. Only a fixed code and the diagnosis
// errors.ts recognises cross this boundary.
async function boundary<T>(code: Code, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    throw new FixedError(code, error);
  }
}

type Message = { ts?: string; user?: string; text?: string; subtype?: string };
type Page = { messages?: Message[]; response_metadata?: { next_cursor?: string } };
// The one Web API method the history reader calls, so a test can supply it without a network.
export type RepliesClient = {
  conversations: { replies: (args: { channel: string; ts: string; limit: number; cursor?: string }) => Promise<Page> };
};

const pageLimit = 5;

// A Slack ts is seconds and microseconds as decimal text; floating point cannot order it exactly.
function instant(ts: string | undefined): bigint | undefined {
  const match = /^(\d+)\.(\d{1,6})$/.exec(ts ?? '');
  return match ? BigInt(match[1]!) * 1_000_000n + BigInt(match[2]!.padEnd(6, '0')) : undefined;
}

// Slack escapes only these three in message text. &amp; decodes last, so '&amp;lt;' stays '&lt;'.
const decode = (text: string) => text.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');

// The thread's earlier messages from this bot and from allowed users, newest kept within the caps.
// Every other author's text is dropped before it can reach the model.
export function threadHistory(config: Config, client: RepliesClient): History {
  const mention = `<@${config.bot_user}>`;
  return async (event, signal) => {
    const caps = config.thread_history;
    const before = instant(event.ts);
    if (!caps || before === undefined) throw new FixedError('slack_history_failed');
    const turns: Turn[] = [];
    let cursor: string | undefined;
    let reached = false;
    for (let page = 0; page < pageLimit && !reached; page++) {
      if (signal.aborted) throw new FixedError('slack_history_failed', signal.reason);
      const response = await boundary('slack_history_failed', () =>
        client.conversations.replies({ channel: event.channel, ts: event.thread, limit: 200, ...(cursor ? { cursor } : {}) }));
      for (const message of response.messages ?? []) {
        const at = instant(message.ts);
        if (at === undefined || at >= before) {
          reached ||= at !== undefined;
          continue;
        }
        const role = message.user === config.bot_user ? 'assistant'
          : message.user !== undefined && config.users.includes(message.user) ? 'user' : undefined;
        if (!role || message.subtype !== undefined || typeof message.text !== 'string') continue;
        const raw = message.text.startsWith(mention) ? message.text.slice(mention.length) : message.text;
        const content = decode(raw.trim());
        if (content) turns.push({ role, content });
      }
      cursor = response.response_metadata?.next_cursor || undefined;
      if (!cursor) reached = true;
    }
    // Replies arrive oldest first. A thread longer than the pages read would lose its newest turns.
    if (!reached) throw new FixedError('slack_history_failed');

    let chars = event.text.length;
    let kept = 0;
    while (kept < turns.length && kept < caps.max_messages) {
      const next = turns[turns.length - 1 - kept]!.content.length;
      if (chars + next > caps.max_chars) break;
      chars += next;
      kept++;
    }
    const recent = turns.slice(turns.length - kept);
    const start = recent.findIndex((turn) => turn.role === 'user');
    const history = start === -1 ? [] : recent.slice(start);
    log.info({ event: 'thread_history_read', event_id: event.event_id, turns: history.length,
      dropped: turns.length - kept });
    return history;
  };
}

export function slack(config: Config, onConnection: (connected: boolean) => void = () => {}) {
  const { token, appToken } = slackTokens(config);
  const receiver = new SocketModeReceiver({ appToken, logger, logLevel: LogLevel.ERROR });
  receiver.client.on('connected', () => { onConnection(true); });
  for (const state of ['disconnected', 'reconnecting']) receiver.client.on(state, () => { onConnection(false); });
  // Deferred, so the token check runs inside start() and its failure reaches the boundary.
  const app = new App({
    token,
    receiver,
    deferInitialization: true,
    clientOptions: { retryConfig: { retries: 0 }, rejectRateLimitedCalls: true, timeout: 30_000 },
    logLevel: LogLevel.ERROR,
    logger,
  });
  const send: Send = (event, reply) =>
    boundary('slack_send_failed', async () => { await app.client.chat.postMessage(slackReply(event, reply)); });
  return {
    send,
    history: threadHistory(config, app.client),
    async start(runtime: Runtime) {
      app.error(async () => { log.error({ event: 'slack_listener_failed' }); });
      app.event('message', async ({ body }) => { await runtime.receive(body, AbortSignal.timeout(120_000)); });
      app.event('app_mention', async ({ body }) => { await runtime.receive(body, AbortSignal.timeout(120_000)); });
      await boundary('slack_start_failed', async () => { await app.init(); await app.start(); });
      log.info({ event: 'socket_mode_started' });
    },
  };
}

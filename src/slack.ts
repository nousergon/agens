import { App, LogLevel, SocketModeReceiver } from '@slack/bolt';
import { WebClient } from '@slack/web-api';
import type { BlockAction, types } from '@slack/bolt';
import { card, collect, decide, keepCards } from './approve.js';
import { REPLY_DEADLINE_S, slackBotToken, slackTokens } from './config.js';
import type { Config } from './config.js';
import { escape, slackPost, slackReply } from './events.js';
import { FixedError, failure } from './errors.js';
import type { Code } from './errors.js';
import { Fires, notices } from './lead.js';
import { models } from './router.js';
import type { Catalog } from './router.js';
import { ACKNOWLEDGED, log } from './runtime.js';
import type { History, Offer, Runtime, Send } from './runtime.js';
import { Proposals } from './proposal.js';
import type { JobSlack } from './job.js';
import type { State } from './state.js';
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

// Slack caps a static_select at 100 options of at most 75 characters each; ids past either limit
// are counted as not shown rather than breaking the view.
const MAX_OPTIONS = 100;
const MAX_TEXT = 75;

export function homeView(config: Config, state: State, pickable: readonly string[] | null): types.HomeView {
  const pick = state.getPick();
  const { chain: [active], source } = models(config, pick?.model ?? null, pickable);
  const listed = pickable ?? [];
  const shown = listed.filter((model) => model.length <= MAX_TEXT).slice(0, MAX_OPTIONS);
  const option = (model: string) => ({ text: { type: 'plain_text' as const, text: model }, value: model });
  const notes = [pick ? `Last pick: <@${pick.picked_by}> at ${pick.picked_at}` : 'No pick yet'];
  if (pickable === null) notes.push('The router model list is unavailable');
  if (listed.length > shown.length) notes.push(`${listed.length - shown.length} more models not shown`);
  const section = { type: 'section' as const, text: { type: 'mrkdwn' as const, text: `Active model: \`${active}\` (${source})` } };
  return { type: 'home', blocks: [
    shown.length ? { ...section, accessory: { type: 'static_select', action_id: 'model_pick', options: shown.map(option),
      placeholder: { type: 'plain_text', text: 'Pick a model' },
      ...(shown.includes(active) ? { initial_option: option(active) } : {}) } } : section,
    { type: 'context', elements: [{ type: 'mrkdwn', text: notes.join(' · ') }] },
  ] };
}

// Only a listed chooser in this workspace and app may pick, and only a model the router lists.
export function pickModel(config: Config, state: State, body: BlockAction, pickable: readonly string[] | null): boolean {
  const action = body.actions[0];
  const model = action?.type === 'static_select' ? action.selected_option.value : '';
  let reason: string | undefined;
  if (body.team?.id !== config.workspace) reason = 'wrong_workspace';
  else if (body.api_app_id !== config.app) reason = 'wrong_app';
  else if (!config.model_picker?.choosers.includes(body.user.id)) reason = 'not_a_chooser';
  else if (!pickable?.includes(model)) reason = 'unlisted_model';
  if (reason) {
    log.warn({ event: 'model_pick_refused', reason });
    return false;
  }
  state.setPick(model, body.user.id, new Date().toISOString());
  log.info({ event: 'model_pick_accepted', model });
  return true;
}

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
        // The program's own acknowledgement is not part of the conversation.
        if (role === 'assistant' && message.text === ACKNOWLEDGED) continue;
        const raw = message.text.startsWith(mention) ? message.text.slice(mention.length) : message.text;
        const content = decode(raw.trim());
        if (content) turns.push({ role, content });
      }
      cursor = response.response_metadata?.next_cursor || undefined;
      if (!cursor) reached = true;
    }
    // Replies arrive oldest first. A thread longer than the pages read would lose its newest turns.
    if (!reached) throw new FixedError('slack_history_failed');

    // max_chars bounds the earlier turns. The current message is bounded by admission (20,000 bytes).
    let chars = 0;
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

type MembersPage = { members?: string[]; response_metadata?: { next_cursor?: string } };
// The Web API methods a job calls, so a test can supply them without a network.
export type JobClient = {
  conversations: { members: (args: { channel: string; limit: number; cursor?: string }) => Promise<MembersPage> };
  chat: { postMessage: (args: ReturnType<typeof slackPost>) => Promise<unknown> };
};

// A channel with more members than these pages is refused as unreadable.
const memberPages = 10;

export function jobSlack(client: JobClient): JobSlack {
  return {
    async members(channel, signal) {
      const members: string[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < memberPages; page++) {
        if (signal.aborted) throw new FixedError('slack_members_failed', signal.reason);
        const response = await boundary('slack_members_failed', () =>
          client.conversations.members({ channel, limit: 200, ...(cursor ? { cursor } : {}) }));
        members.push(...response.members ?? []);
        cursor = response.response_metadata?.next_cursor || undefined;
        if (!cursor) return members;
      }
      throw new FixedError('slack_members_failed');
    },
    post: (channel, reply) =>
      boundary('slack_send_failed', async () => { await client.chat.postMessage(slackPost(channel, reply)); }),
  };
}

// A plain operator notice, not a reply: the text is escaped like any other post and never mentions or formats.
// The returned sender accepts either (channel, text) or, with a fixed channel, just (text).
export type NoticeClient = {
  chat: { postMessage: (args: ReturnType<typeof slackPost>) => Promise<unknown> };
};
type NoticeSender = ((first: string, second?: string) => Promise<void>) & ((channel: string, text: string) => Promise<void>);
export function leadSlack(client: NoticeClient, fixed?: string): NoticeSender;
export function leadSlack(client: NoticeClient, channel: string, text: string): Promise<void>;
export function leadSlack(client: NoticeClient, fixed?: string, direct?: string): NoticeSender | Promise<void> {
  const sender: NoticeSender = async (first: string, second?: string): Promise<void> => {
    const channel = second === undefined ? fixed ?? '' : first;
    const text = second === undefined ? first : second;
    await boundary('slack_send_failed', async () => {
      await client.chat.postMessage({ channel, text: escape(text), mrkdwn: true,
        unfurl_links: false, unfurl_media: false });
    });
  };
  return direct === undefined ? sender : sender(fixed ?? '', direct);
}
export function operatorSlack(client: NoticeClient, fixed?: string): NoticeSender;
export function operatorSlack(client: NoticeClient, channel: string, text: string): Promise<void>;
export function operatorSlack(client: NoticeClient, fixed?: string, direct?: string): NoticeSender | Promise<void> {
  return direct === undefined ? leadSlack(client, fixed) : leadSlack(client, fixed ?? '', direct);
}
export function notifySlack(client: NoticeClient, fixed?: string): NoticeSender;
export function notifySlack(client: NoticeClient, channel: string, text: string): Promise<void>;
export function notifySlack(client: NoticeClient, fixed?: string, direct?: string): NoticeSender | Promise<void> {
  return direct === undefined ? leadSlack(client, fixed) : leadSlack(client, fixed ?? '', direct);
}
export function noticeSlack(client: NoticeClient, fixed?: string): NoticeSender;
export function noticeSlack(client: NoticeClient, channel: string, text: string): Promise<void>;
export function noticeSlack(client: NoticeClient, fixed?: string, direct?: string): NoticeSender | Promise<void> {
  return direct === undefined ? leadSlack(client, fixed) : leadSlack(client, fixed ?? '', direct);
}
export function postNotice(client: NoticeClient, channel: string, text: string): Promise<void> {
  return leadSlack(client)(channel, text);
}
export function operatorPost(client: NoticeClient, channel: string, text: string): Promise<void> {
  return postNotice(client, channel, text);
}
export function postChannel(client: NoticeClient, channel: string, text: string): Promise<void> {
  return postNotice(client, channel, text);
}
export function operatorChannel(config: Config): string | undefined {
  return config.channels[0];
}

// Posts each track's stop notice on the same interval as the other serve loops, recording each post before the next
// pass so a repeat is skipped. Returns a function that stops the loop.
export function keepNotices(config: Config, client: NoticeClient, every = 60_000): () => Promise<void> {
  const fires = new Fires(config.state_path);
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pass: Promise<void> = Promise.resolve();
  const send = leadSlack(client);
  const tick = () => {
    pass = notices(config, fires, send, Date.now()).then(() => undefined, (error: unknown) => {
      log.warn({ event: 'lead_notice_failed', ...failure(error) });
    }).then(() => {
      if (!stopped) timer = setTimeout(tick, every).unref();
    });
  };
  tick();
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await pass;
    fires.close();
  };
}

export function webClient(config: Config): WebClient {
  return new WebClient(slackBotToken(config), { logger, logLevel: LogLevel.ERROR, retryConfig: { retries: 0 },
    rejectRateLimitedCalls: true, timeout: 30_000 });
}

export function slack(config: Config, state: State, catalog: Catalog,
                      onConnection: (connected: boolean) => void = () => {}) {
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
  const proposals = config.approvals ? new Proposals(config.state_path) : undefined;
  const offer: Offer | undefined = proposals && ((event) => collect(config, proposals, app.client, event));
  return {
    send,
    offer,
    history: threadHistory(config, app.client),
    async start(runtime: Runtime) {
      app.error(async () => { log.error({ event: 'slack_listener_failed' }); });
      const deadline = (config.reply_deadline_s ?? REPLY_DEADLINE_S) * 1000;
      app.event('message', async ({ body }) => { await runtime.receive(body, AbortSignal.timeout(deadline)); });
      app.event('app_mention', async ({ body }) => { await runtime.receive(body, AbortSignal.timeout(deadline)); });
      if (config.model_picker) {
        app.event('app_home_opened', async ({ event, client }) => {
          if (event.tab !== 'home') return;
          await catalog.refresh(AbortSignal.timeout(5_000)).catch(() => { log.warn({ event: 'model_list_failed' }); });
          await client.views.publish({ user_id: event.user, view: homeView(config, state, catalog.pickable) });
        });
        app.action<BlockAction>('model_pick', async ({ ack, body, client }) => {
          await ack();
          if (pickModel(config, state, body, catalog.pickable)) {
            await client.views.publish({ user_id: body.user.id, view: homeView(config, state, catalog.pickable) });
          }
        });
      }
      if (proposals) {
        for (const action of ['proposal_approve', 'proposal_reject']) {
          app.action<BlockAction>(action, async ({ ack, body, client }) => {
            await ack();
            const row = decide(config, proposals, body);
            if (row?.card_ts) await client.chat.update({ channel: row.channel, ts: row.card_ts, ...card(row) });
          });
        }
      }
      await boundary('slack_start_failed', async () => { await app.init(); await app.start(); });
      log.info({ event: 'socket_mode_started' });
      // Cards whose post failed are posted at start and on an interval, with or without new events.
      if (proposals) keepCards(proposals, app.client);
      if (config.leads && config.channels.length) keepNotices(config, app.client);
    },
  };
}

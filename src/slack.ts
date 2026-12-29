import { App, LogLevel, SocketModeReceiver } from '@slack/bolt';
import { WebClient } from '@slack/web-api';
import type { BlockAction, types } from '@slack/bolt';
import { card, collect, decide, keepCards } from './approve.js';
import { REPLY_DEADLINE_S, slackBotToken, slackTokens } from './config.js';
import type { Config } from './config.js';
import { slackPost, slackReply } from './events.js';
import { Fires, notices } from './lead.js';
import { failure, FixedError } from './errors.js';
import type { Code } from './errors.js';
import { models } from './router.js';
import type { Catalog } from './catalog.js';
import { ACKNOWLEDGED, log } from './runtime.js';
import type { History, Offer, Runtime, Send } from './runtime.js';
import { Proposals } from './proposal.js';
import type { JobSlack } from './job.js';
import type { State } from './state.js';
import type { Turn } from './router.js';

// A YAML scalar for the app name: plain when safe, otherwise JSON quoting, which YAML also accepts.
function scalar(value: string): string {
  return /^[A-Za-z0-9][A-Za-z0-9 ._-]*$/.test(value) ? value : JSON.stringify(value);
}

function botScopes(config: Config): string[] {
  const scopes = ['app_mentions:read', 'chat:write', 'im:read', 'im:history'];
  if (config.thread_history) scopes.push('channels:history', 'groups:history');
  if (config.jobs) scopes.push('channels:read', 'groups:read');
  return scopes.sort();
}

// The Slack app manifest for this config: only the events, scopes and settings the config uses.
export function slackManifest(config: Config, name: string): string {
  const events = ['app_mention', 'message.im'];
  const home = Boolean(config.model_picker || config.approvals);
  if (home) events.push('app_home_opened');
  const lines = [
    'display_information:',
    `  name: ${scalar(name)}`,
    'features:',
    '  bot_user:',
    `    display_name: ${scalar(name)}`,
    '    always_online: false',
  ];
  if (home) {
    lines.push('  app_home:',
      '    home_tab_enabled: true',
      '    messages_tab_enabled: true',
      '    messages_tab_read_only_enabled: false');
  }
  lines.push('oauth_config:', '  scopes:', '    bot:');
  for (const scope of botScopes(config)) lines.push(`      - ${scope}`);
  lines.push('settings:', '  event_subscriptions:', '    bot_events:');
  for (const event of events) lines.push(`      - ${event}`);
  if (home) lines.push('  interactivity:', '    is_enabled: true');
  lines.push('  socket_mode_enabled: true');
  return `${lines.join('\n')}\n`;
}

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

export function homeView(config: Config, state: State, catalog: Catalog): types.HomeView {
  const listed = catalog.pickable;
  const pick = state.getPick(listed);
  const { chain: [active], source } = models(config, pick?.model ?? null, listed);
  const scheduled = config.router.models[0];
  const describe = (id: string) => {
    const version = catalog.version(id);
    return version ? `${catalog.name(id)} (${version})` : `\`${id}\``;
  };
  const lines = [`Conversation model: ${describe(active)} (${source === 'pick' ? 'pick' : 'settings'})`,
    `Scheduled work: ${describe(scheduled)}`];
  if (active !== scheduled) lines.push('Scheduled work uses a different model.');
  const options = (listed ?? []).map((value) => {
    const version = catalog.version(value);
    return { text: { type: 'plain_text' as const, text: catalog.name(value) }, value,
      ...(version && { description: { type: 'plain_text' as const, text: [...version].slice(0, 75).join('') } }) };
  });
  const initial = options.find(({ value }) => value === active);
  const notes = [pick ? `Last pick: <@${pick.picked_by}> at ${pick.picked_at}` : 'No pick yet'];
  if (listed === null) notes.push('The router model list is unavailable');
  if (catalog.size > options.length) notes.push(`${catalog.size - options.length} more models not shown`);
  const section = { type: 'section' as const, text: { type: 'mrkdwn' as const, text: lines.join('\n') } };
  return { type: 'home', blocks: [
    options.length ? { ...section, accessory: { type: 'static_select', action_id: 'model_pick', options,
      placeholder: { type: 'plain_text', text: 'Pick a model' },
      ...(initial ? { initial_option: initial } : {}) } } : section,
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

// The two read-only Web API methods that tell whether a person is there (scopes `users:read` and `dnd:read`).
export type PresenceClient = {
  users: { getPresence: (args: { user: string }) => Promise<{ presence?: string }> };
  dnd: { info: (args: { user: string }) => Promise<{ dnd_enabled?: boolean; next_dnd_start_ts?: number; next_dnd_end_ts?: number }> };
};

// Away, or in do-not-disturb hours. When Slack can't tell, the person counts as there: too early beats never.
export async function isAway(client: PresenceClient, user: string, now = Date.now() / 1000): Promise<boolean> {
  try {
    const [{ presence }, dnd] = await boundary('slack_presence_failed', () =>
      Promise.all([client.users.getPresence({ user }), client.dnd.info({ user })]));
    return presence === 'away'
      || (dnd.dnd_enabled === true && (dnd.next_dnd_start_ts ?? Infinity) <= now && now < (dnd.next_dnd_end_ts ?? 0));
  } catch (error) {
    log.warn({ event: 'presence_unread', ...failure(error) });
    return false;
  }
}

// Serve posts to the first configured channel. Wait for Slack before scheduling the next pass.
export function keepNotices(config: Config, client: Pick<JobClient, 'chat'>, every = 60_000): () => Promise<void> {
  const { leads, channels: [channel] } = config;
  if (!leads || !channel) return async () => {};
  const fires = new Fires(config.state_path);
  const post = (text: string) => boundary('slack_send_failed', async () => {
    await client.chat.postMessage(slackPost(channel, text));
  });
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pass: Promise<void>;
  const tick = () => {
    pass = notices(leads, fires, post).catch((error: unknown) => {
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

export function webClient(config: Config, timeout = 30_000): WebClient {
  return new WebClient(slackBotToken(config), { logger, logLevel: LogLevel.ERROR, retryConfig: { retries: 0 },
    rejectRateLimitedCalls: true, timeout });
}

// The SDK splits the x-oauth-scopes header into response_metadata.scopes. A token is
// an OAuth 2.0 scope-token (RFC 6749), excluding Slack's comma separator.
const invalidScopeChar = /[^\x21\x23-\x2b\x2d-\x5b\x5d-\x7e]/;

export function slackScopeCheck(config: Config, client: Pick<WebClient, 'auth'>): () => Promise<string[] | null> {
  const required = botScopes(config);
  let previous: string[] = [];
  let unread = false;
  return async () => {
    let granted: Set<string>;
    try {
      const response = await client.auth.test();
      const scopes = response.response_metadata?.scopes;
      if (response.ok !== true || !Array.isArray(scopes) ||
        !scopes.every((scope: unknown) => typeof scope === 'string' && scope.length > 0 && !invalidScopeChar.test(scope))) {
        throw new TypeError();
      }
      granted = new Set(scopes);
    } catch (error) {
      if (!unread) log.error({ event: 'slack_scopes_unread', ...failure(error) });
      unread = true;
      return null;
    }
    unread = false;
    const missing = required.filter((scope) => !granted.has(scope));
    if (missing.length && (missing.length !== previous.length || missing.some((scope, i) => scope !== previous[i]))) {
      log.error({ event: 'slack_scopes_missing', scopes: missing });
    }
    previous = missing;
    return missing;
  };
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
          await client.views.publish({ user_id: event.user, view: homeView(config, state, catalog) });
        });
        app.action<BlockAction>('model_pick', async ({ ack, body, client }) => {
          await ack();
          if (pickModel(config, state, body, catalog.pickable)) {
            await client.views.publish({ user_id: body.user.id, view: homeView(config, state, catalog) });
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
      keepNotices(config, app.client);
    },
  };
}

import type { KnownEventFromType } from '@slack/bolt';
import { z } from 'zod';
import type { Config } from './config.js';

type SlackEvent = KnownEventFromType<'message' | 'app_mention'>;
const nonempty = z.string().min(1);

const envelope = z.object({
  team_id: nonempty,
  api_app_id: nonempty,
  event_id: nonempty,
  is_ext_shared_channel: z.boolean().optional(),
  event: z.object({
    type: z.enum(['message', 'app_mention'] satisfies SlackEvent['type'][]),
    user: nonempty,
    channel: nonempty,
    channel_type: z.string().optional(),
    text: nonempty,
    ts: nonempty,
    thread_ts: nonempty.optional(),
    is_ext_shared_channel: z.boolean().optional(),
    bot_id: z.unknown().optional(),
    subtype: z.unknown().optional(),
  }),
});

export type Kind = 'dm' | 'mention';
// ts is the admitted message's own timestamp. threaded is true when it was posted inside a thread.
export type Event = { event_id: string; kind: Kind; text: string; channel: string; thread: string; ts: string;
  threaded: boolean; implicit?: boolean; user?: string };

export function listedSlackUser(config: Config, workspace: string, app: string, user: string): boolean {
  return workspace === config.workspace && app === config.app && config.users.includes(user) && user !== config.bot_user;
}

// Slack user mentions, including the older form with a display label.
export const userMentions = (text: string) => Array.from(text.matchAll(/<@([UW][A-Z0-9]+)(?:\|[^<>]*)?>/g), (match) => match[1]!);

export function admit(config: Config, input: unknown): Event | undefined {
  const parsed = envelope.safeParse(input);
  if (!parsed.success) return;
  const { data } = parsed;
  const event = data.event;
  if (!listedSlackUser(config, data.team_id, data.api_app_id, event.user) ||
      event.bot_id || event.subtype || data.is_ext_shared_channel || event.is_ext_shared_channel ||
      Buffer.byteLength(event.text) > 20_000) return;
  const dm = event.type === 'message' && event.channel_type === 'im';
  if (dm ? !event.channel.startsWith('D') : !config.channels.includes(event.channel)) return;
  const implicit = event.type === 'message' && !dm;
  if (implicit && (!config.thread_history || (event.channel_type !== 'channel' && event.channel_type !== 'group') ||
      !event.thread_ts || event.thread_ts === event.ts || userMentions(event.text).length)) return;
  const mention = `<@${config.bot_user}>`;
  const text = (event.text.startsWith(mention) ? event.text.slice(mention.length) : event.text).trim();
  if (text) {
    return { event_id: data.event_id, kind: dm ? 'dm' : 'mention', text,
      channel: event.channel, thread: event.thread_ts ?? event.ts, ts: event.ts,
      threaded: event.thread_ts !== undefined, user: event.user, ...implicit ? { implicit } : {} };
  }
}

export function slackReply(event: Event, reply: string) {
  return slackPost(event.channel, reply, event.thread);
}

// Slack's three escapes, so text can never mention or link.
export const escape = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

// Plain text with Slack's three escapes, so a reply can never mention, link or format.
export function slackPost(channel: string, reply: string, thread?: string) {
  return {
    channel,
    ...thread === undefined ? {} : { thread_ts: thread },
    text: escape(reply),
    mrkdwn: false,
    unfurl_links: false,
    unfurl_media: false,
  };
}

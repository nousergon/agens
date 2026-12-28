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

// A reminder is the agent's own follow-up, due now in the thread it was promised in.
export type Kind = 'dm' | 'mention' | 'reminder';
// ts is the admitted message's own timestamp. threaded is true when it was posted inside a thread.
export type Event = { event_id: string; kind: Kind; text: string; channel: string; thread: string; ts: string;
  threaded: boolean; user?: string };

export function admit(config: Config, input: unknown): Event | undefined {
  const parsed = envelope.safeParse(input);
  if (!parsed.success) return;
  const { data } = parsed;
  const event = data.event;
  if (data.team_id !== config.workspace || data.api_app_id !== config.app ||
      !config.users.includes(event.user) || event.user === config.bot_user ||
      event.bot_id || event.subtype || data.is_ext_shared_channel || event.is_ext_shared_channel ||
      Buffer.byteLength(event.text) > 20_000) return;
  const dm = event.type === 'message';
  if (dm ? !(event.channel_type === 'im' && event.channel.startsWith('D')) :
      !config.channels.includes(event.channel)) return;
  const mention = `<@${config.bot_user}>`;
  const text = (event.text.startsWith(mention) ? event.text.slice(mention.length) : event.text).trim();
  if (text) {
    return { event_id: data.event_id, kind: dm ? 'dm' : 'mention', text,
      channel: event.channel, thread: event.thread_ts ?? event.ts, ts: event.ts,
      threaded: event.thread_ts !== undefined, user: event.user };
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

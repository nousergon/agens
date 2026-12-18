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
export type Event = { event_id: string; kind: Kind; text: string; channel: string; thread: string };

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
  // Slack escapes &, < and > in message text; decode them once here, at the Slack boundary.
  const text = (event.text.startsWith(mention) ? event.text.slice(mention.length) : event.text)
    .replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&').trim();
  if (text) {
    return { event_id: data.event_id, kind: dm ? 'dm' : 'mention', text,
      channel: event.channel, thread: event.thread_ts ?? event.ts };
  }
}

/** Slack's own escaping of message text; admit() reverses it once. */
export const slackEscape = (text: string): string =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

export function slackReply(event: Event, reply: string) {
  return {
    channel: event.channel,
    thread_ts: event.thread,
    text: slackEscape(reply),
    mrkdwn: false,
    unfurl_links: false,
    unfurl_media: false,
  };
}

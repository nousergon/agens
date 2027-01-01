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

export function slackReply(event: Event, reply: string, dated = false) {
  if (dated) return { channel: event.channel, thread_ts: event.thread, text: reply };
  return slackPost(event.channel, reply, event.thread);
}

// A canvas, opened at one of its headings when `section` is given.
export const canvasLink = (workspace: string, canvas: string, section?: string) =>
  `https://slack.com/docs/${workspace}/${canvas}${section ? `?focus_section_id=${section}` : ''}`;

// Slack's three escapes, so text can never mention or link.
export const escape = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

// Plan completion notices must stay plain even when they contain an address.
export function plainPost(channel: string, reply: string, thread?: string) {
  return {
    channel,
    ...thread === undefined ? {} : { thread_ts: thread },
    text: escape(reply),
    mrkdwn: false,
    unfurl_links: false,
    unfurl_media: false,
  };
}

type Part = ({ type: 'text'; text: string } | { type: 'link'; url: string; text?: string }) & { style?: { bold: true } };

function* spans(reply: string) {
  let from = 0;
  let open: number | undefined;
  let ticks = '';
  for (const { index, 0: token } of reply.matchAll(/`+|\*{2,}|[\r\n]/g)) {
    if (ticks) {
      if (token === ticks) {
        yield { text: reply.slice(from, index + ticks.length), code: true };
        from = index + ticks.length;
        ticks = '';
      }
    } else if (token.startsWith('`')) {
      if (index > from) yield { text: reply.slice(from, index) };
      from = index;
      ticks = token;
      open = undefined;
    } else if (token === '**') {
      if (open !== undefined && !/\s/.test(reply[index - 1]!)) {
        if (open > from) yield { text: reply.slice(from, open) };
        yield { text: reply.slice(open + 2, index), bold: true };
        from = index + 2;
        open = undefined;
      } else if (/\S/.test(reply.charAt(index + 2))) {
        open = index;
      }
    } else if (token === '\n' || token === '\r') {
      open = undefined;
    }
  }
  if (from < reply.length) yield { text: reply.slice(from), code: !!ticks };
}

function links(reply: string): Part[] {
  const parts: Part[] = [];
  const start = /(?:\[([^[\]\r\n]+)\]\(|\b)(https?:\/\/)/gi;
  let from = 0;
  let match;
  while ((match = start.exec(reply))) {
    const label = match[1];
    const at = start.lastIndex - match[2]!.length;
    // A closing parenthesis belongs to the address only if it closes one inside it.
    let depth = 0;
    let end = start.lastIndex;
    while (end < reply.length && !/[\s<>"|\\]/.test(reply[end]!)) {
      if (reply[end] === '(') depth++;
      if (reply[end] === ')' && depth-- === 0) break;
      end++;
    }
    start.lastIndex = end;
    if (label && reply[end] !== ')') continue;
    const address = reply.slice(at, end);
    const url = label ? address : address.replace(/[.,;:!?]+$/, '');
    if (!URL.canParse(url)) continue;
    if (match.index > from) parts.push({ type: 'text', text: reply.slice(from, match.index) });
    parts.push(label ? { type: 'link', url, text: label } : { type: 'link', url });
    from = at + url.length + (label ? 1 : 0);
    start.lastIndex = from;
  }
  if (from < reply.length) parts.push({ type: 'text', text: reply.slice(from) });
  return parts;
}

export function slackPost(channel: string, reply: string, thread?: string) {
  const elements: Part[] = [];
  let plain = '';
  for (const { text, bold, code } of spans(reply)) {
    plain += text;
    if (reply.length > 3000) continue;
    if (code) elements.push({ type: 'text', text });
    else for (const part of links(text)) {
      if (bold) part.style = { bold: true };
      elements.push(part);
    }
  }
  if (elements.length > 100 || !elements.some((part) => part.style || part.type === 'link')) {
    return plainPost(channel, plain, thread);
  }
  const fallback = elements.map((part) => part.type === 'text' ? part.text
    : part.text ? `${part.text} (${part.url})` : part.url).join('');
  return {
    ...plainPost(channel, fallback, thread),
    parse: 'none' as const,
    blocks: [{ type: 'rich_text' as const, elements: [{ type: 'rich_text_section' as const, elements }] }],
  };
}

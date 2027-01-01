import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { WebClient } from '@slack/web-api';
import { z } from 'zod';
import { allowedUnattended } from './approve.js';
import { readJson } from './config.js';
import type { Config } from './config.js';
import { failure, FixedError } from './errors.js';
import { permissionRefusal } from './proposal.js';
import type { Action, Proposals } from './proposal.js';
import { log } from './runtime.js';
import { canvasId, todoItem } from './state.js';
import type { State } from './state.js';

const row = z.object({
  kind: z.enum(['merge', 'ask']), item: todoItem, url: z.string(),
  // The one sentence that the reader gets. Without it the item isn't shown.
  say: z.string().trim().min(1).max(300).refine((s) => !/[\r\n]/.test(s)).nullable(),
  command: z.string().min(1).refine((s) => !/[\r\n]/.test(s) && !s.includes('```')).nullable(),
  // Where its reader goes for it: a file to download, or the page with the answer.
  link: z.string().nullable(),
});
type Row = z.infer<typeof row> & { say: string };
const file = z.object({ generated_utc: z.iso.datetime({ offset: true }), rows: z.array(row) });
const minute = 60_000;
export const todoInterval = 5 * minute;
const groups = ['Approve', 'Merge', 'Run'] as const;
const paste = 'Paste this to merge all of them';
const empty = 'Nothing to do right now';
const footer = 'This page is rewritten by a program. Keep notes elsewhere.'
const document = (markdown: string) => ({ type: 'markdown', markdown });

function secure(address: string) {
  const url = URL.parse(address);
  if (!url || url.protocol !== 'https:' || url.username || url.password) return;
  return url.href.replaceAll('(', '%28').replaceAll(')', '%29');
}

function read(path: string, now: number) {
  const data = file.parse(readJson(path));
  const generated = Date.parse(data.generated_utc);
  if (!(generated <= now && now - generated <= 60 * minute)) throw new TypeError();
  const rows = new Map<string, Row>();
  for (const entry of data.rows) {
    const url = secure(entry.url);
    if (!url || entry.say === null) continue;
    if (rows.has(url)) throw new TypeError();
    rows.set(url, { ...entry, say: entry.say, url, link: entry.link && (secure(entry.link) ?? null) });
  }
  return { generated, rows };
}

const group = ({ kind, say }: Row) =>
  kind === 'merge' ? 'Merge' : /^(?:Answer|Approve|Choose|Decide|Tell)\b/.test(say) ? 'Approve' : 'Run';
const fence = (commands: string[]) => '```\n' + commands.join('\n') + '\n```';

/** The whole page. `mark` holds the box and the remark of the item with that link. */
function list({ title, merge }: NonNullable<Config['todo']>, rows: Map<string, Row>, mark: (url: string) => [string, string]) {
  const blocks = [`# ${title}`];
  for (const name of groups) {
    const members = [...rows.values()].filter((row) => group(row) === name);
    if (members.length) blocks.push(`## ${name}`);
    for (const row of members) {
      const [box, remark] = mark(row.url);
      const say = row.say.replace(/[\\`*_{}[\]<>#|~]/g, '\\$&');
      blocks.push(`- [${box}] [${say}](${row.url})${row.link ? ` ([open it](${row.link}))` : ''}${remark}`);
      if (name !== 'Merge' && row.command) blocks.push(fence([row.command]));
    }
    if (name !== 'Merge') continue;
    const commands = merge && members.length
      ? [[merge.command, ...members.map(({ item }) => item.replace('#', '/'))].join(' ')]
      : members.flatMap(({ command }) => command ?? []);
    if (commands.length) blocks.push(`### ${paste}`, fence(commands), ...merge ? [merge.note] : []);
  }
  if (blocks.length === 1) blocks.push(`## ${empty}`);
  blocks.push(footer);
  // Boxes in a row are one list. A list that is cut by blank lines looks torn.
  return blocks.join('\n\n').replace(/^(- .*)\n\n(?=- )/gm, '$1\n');
}

function closeAsk(config: Config, store: Proposals | undefined, row: Row, tick: string, now: number) {
  const url = new URL(row.url);
  const [, owner, name, number] = /^\/([^/]+)\/([^/]+)\/issues\/(\d+)\/?$/.exec(url.pathname) ?? [];
  const action: Action = { kind: 'github_issue_edit', repo: `${owner}/${name}`, number: Number(number),
    state: 'closed', reason: 'completed' };
  const rules = config.approvals;
  if (!store || !rules
    || url.hostname !== new URL(rules.github_api_url).hostname.replace(/^api\./, '')
    || row.item !== `${name}#${number}` || !Number.isSafeInteger(action.number)
    || permissionRefusal(config, action) || !allowedUnattended(config, action)) {
    return false;
  }
  const added = store.add(`todo:${row.item}:${tick}`, JSON.stringify(action), { channel: config.todo!.channel, thread: '' },
    now, now + rules.expire_minutes * minute, rules.unattended!.max_per_hour);
  if (added?.status === 'pending') log.warn({ event: 'backstop_hit', backstop: 'unattended_max_per_hour' });
  return true;
}

type Client = Pick<WebClient, 'apiCall'>;
async function call(client: Client, method: string, args: Record<string, unknown>) {
  const result = await client.apiCall(method, args);
  if (result.ok !== true) throw new FixedError('todo_pass_failed', { data: result });
  return z.looseObject({}).parse(result);
}

async function canvas(client: Client, channel: string) {
  const info = await call(client, 'conversations.info', { channel });
  const existing = z.object({ properties: z.object({ canvas: z.object({ file_id: canvasId }).optional() })
    .optional() }).parse(info.channel);
  if (existing.properties?.canvas) return existing.properties.canvas.file_id;
  // Empty, so that the next pass can take it when this answer is lost.
  const created = await call(client, 'conversations.canvases.create', { channel_id: channel });
  return canvasId.parse(created.canvas_id);
}

type Saved = NonNullable<ReturnType<State['todo']>>;

/** Each item's box, known by the exact link of its sentence. Copies of a box that disagree are for the reader to settle. */
function parse(markdown: string) {
  const boxes = new Map<string, boolean>();
  let fence = '';
  for (const line of markdown.split(/\r?\n/)) {
    const mark = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (mark?.startsWith(fence) && line.trim() === mark) fence = '';
      continue;
    }
    if (mark) fence = mark;
    const [, box, link] = /^[-*] \[([ xX])\] \[(?:\\.|[^\\\]])*\]\((https:[^\s()]+)\)/.exec(line) ?? [];
    if (!link) continue;
    const url = secure(link);
    if (!url) continue;
    const ticked = box !== ' ';
    if ((boxes.get(url) ?? ticked) !== ticked) throw new FixedError('todo_copies_disagree');
    boxes.set(url, ticked);
  }
  return boxes;
}

async function sync(config: Config, state: State, client: Client, proposals: Proposals | undefined,
                    input: ReturnType<typeof read>, previous: Saved | undefined, clock: () => number, refused: () => void) {
  const { channel, tell, title } = config.todo!;
  const { generated, rows } = input;
  // Looked up again until a write is confirmed, because a canvas that is in use may be deleted to make room.
  const canvas_id = previous?.text === undefined ? await canvas(client, channel) : previous.canvas;
  const saved: Saved = { items: {}, ...previous, canvas: canvas_id, generated };
  const save = () => state.saveTodo(channel, saved);
  save();
  const { content } = z.object({ content: z.string() }).parse(await call(client, 'canvases.getContent', { canvas_id }));
  // Until a write is confirmed the canvas is ours only when it is empty, or holds a page whose confirmation got lost.
  if (saved.text === undefined && content.trim() && !content.includes(footer)) throw new FixedError('todo_canvas_in_use');
  const boxes = parse(content);
  const now = clock();

  for (const url of rows.keys()) saved.items[url] ??= { told: false, seen: now, askTick: null };
  const due = (url: string) => generated >= (saved.items[url]!.tick ?? Infinity) + 10 * minute;
  for (const [url, entry] of Object.entries(saved.items)) {
    const ticked = boxes.get(url);
    // A tick lasts as long as its box is ticked on the canvas, also when its item left the file before the box could go.
    if (!ticked) {
      entry.askTick = null;
      delete entry.tick;
    } else if (rows.get(url)?.kind === 'ask') entry.askTick ??= randomUUID();
    else if (rows.has(url)) {
      entry.askTick = null;
      entry.tick ??= now;
    }
    if (due(url)) entry.open = true;
    if (rows.has(url)) entry.seen = now;
    else if (now - entry.seen > 7 * 1440 * minute && !boxes.has(url)) delete saved.items[url];
  }
  // Keep every tick before a Slack error can interrupt the pass.
  save();
  for (const [url, row] of rows) {
    const { askTick } = saved.items[url]!;
    if (row.kind === 'ask' && askTick && !closeAsk(config, proposals, row, askTick, now)) refused();
  }

  const box = (url: string) => Boolean(saved.items[url]!.askTick) || (saved.items[url]!.tick !== undefined && !due(url));
  const page = (ticks: boolean) => list(config.todo!, rows, (url) =>
    [ticks && box(url) ? 'x' : ' ', saved.items[url]!.open ? ', still open' : '']);
  const text = page(false);
  if (text !== saved.text || [...rows.keys()].some((url) => boxes.get(url) !== box(url))) {
    if (saved.text) saved.text = '';
    save();
    // Without a section ID Slack replaces the whole canvas, in one step.
    await call(client, 'canvases.edit', { canvas_id, changes: [{ operation: 'replace', document_content: document(page(true)) }] });
    for (const [url, entry] of Object.entries(saved.items)) {
      if (!rows.has(url)) entry.askTick = null;
      if (!rows.has(url) || due(url)) delete entry.tick;
    }
    saved.text = text;
    save();
  }

  const pending = [...rows.keys()].filter((url) => !saved.items[url]!.told);
  const sendAt = clock();
  const hour = Number(new Intl.DateTimeFormat('en', { timeZone: tell.timezone, hour: 'numeric', hourCycle: 'h23' }).format(sendAt));
  if (!pending.length || hour < tell.from_hour || hour >= tell.to_hour ||
    (saved.last !== undefined && sendAt - saved.last < tell.every_minutes * minute)) return;
  for (const url of pending) saved.items[url]!.told = true;
  saved.last = sendAt;
  save();
  const mentions = [...new Set(tell.users)].map((user) => `<@${user}>`).join(' ');
  const link = `<https://slack.com/docs/${config.workspace}/${canvas_id}|${title}>`;
  await call(client, 'chat.postMessage', { channel, text: `${mentions} ${pending.length} new · ${link}`,
    unfurl_links: false, unfurl_media: false });
}

const running = new WeakSet<State>();
export async function todoPass(config: Config, state: State, client: Client, proposals?: Proposals, clock = Date.now) {
  if (!config.todo || running.has(state)) return;
  running.add(state);
  const { channel, items_path } = config.todo;
  let lock: DatabaseSync | undefined;
  let alarm: NodeJS.Timeout | undefined;
  let started = false;
  try {
    // A separate SQLite lock, as for wiki consolidation, leaves the event and proposal writers free.
    if (config.state_path !== ':memory:') {
      lock = new DatabaseSync(config.state_path + '.todo.lock', { timeout: 0 });
      lock.exec('BEGIN EXCLUSIVE');
    }
    state.recordTodoPass(channel, clock(), 'running');
    started = true;
    log.info({ event: 'todo_pass_started' });
    alarm = setTimeout(() => log.error({ event: 'todo_pass_overdue' }), todoInterval).unref();
    const previous = state.todo(channel);
    let input;
    try {
      input = read(items_path, clock());
      if (previous && input.generated < previous.generated) throw new TypeError();
    } catch (error) {
      state.recordTodoPass(channel, clock(), 'skipped');
      log.warn({ event: 'todo_skipped', ...failure(new FixedError('todo_file_invalid', error)) });
      return;
    }
    let partial = false;
    await sync(config, state, client, proposals, input, previous, clock, () => {
      partial = true;
      log.warn({ event: 'todo_close_refused' });
    });
    state.recordTodoPass(channel, clock(), partial ? 'partial' : 'finished');
  } catch (error) {
    log.warn({ event: 'todo_failed', ...failure(error instanceof FixedError ? error : new FixedError('todo_pass_failed', error)) });
    if (started) {
      try {
        state.recordTodoPass(channel, clock(), 'failed');
      } catch {
        log.error({ event: 'todo_record_failed' });
      }
    }
  } finally {
    clearTimeout(alarm);
    lock?.close();
    running.delete(state);
  }
}

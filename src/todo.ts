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
const notes = 'Your own notes';
// Slack may give a quote back as another sign, so a line is compared by its letters and digits, and by what it is.
const plain = (text: string) => text.replace(/[^\p{L}\p{N}]+/gu, '');
const boxed = /^\s*[-*] \[([ xX])\] /;
const key = (line: string) => (line.startsWith('```') ? 'code ' : /^#+ /.test(line) ? 'heading ' : boxed.test(line) ? 'box ' : 'text ')
  + plain(line.replace(boxed, ''));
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

/** Everything above the reader's own notes. `mark` holds the box and the remark of the item with that link. */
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

async function canvas(client: Client, channel: string, title: string) {
  const info = await call(client, 'conversations.info', { channel });
  const existing = z.object({ properties: z.object({ canvas: z.object({ file_id: canvasId }).optional() })
    .optional() }).parse(info.channel);
  if (existing.properties?.canvas) return existing.properties.canvas.file_id;
  const created = await call(client, 'conversations.canvases.create', { channel_id: channel,
    document_content: document(`# ${title}`) });
  return canvasId.parse(created.canvas_id);
}

type Saved = NonNullable<ReturnType<State['todo']>>;

/** One line, or a whole block of code. */
const parts = (markdown: string) => markdown.match(/^```[^\n]*\n(?:[^]*?\n)??```[^\n]*$|^.*$/gm) ?? [];

/**
 * Only a line that this program wrote is its own. Every other line, and all below the notes' heading, is the reader's.
 * The boxes are keyed by the link of their item. A copied line counts as ticked when every copy is.
 */
function parse(markdown: string, written: string[]) {
  const ours = new Map(written.flatMap(parts).map((part) => [key(part), /\]\((https:[^\s()]+)\)/.exec(part)?.[1]]));
  const boxes = new Map<string, boolean>();
  const all = parts(markdown.replaceAll('\r\n', '\n'));
  const end = all.findIndex((part) => key(part) === key(`## ${notes}`));
  const own = all.slice(0, end < 0 ? undefined : end).filter((part) => {
    if (!ours.has(key(part))) return part.trim();
    const url = ours.get(key(part));
    const box = boxed.exec(part)?.[1];
    if (url && box) boxes.set(url, box !== ' ' && (boxes.get(url) ?? true));
    return false;
  });
  if (end >= 0) own.push(...all.slice(end + 1));
  return { boxes, own: own.join('\n').replace(/^\s*\n|\s+$/g, '') };
}

async function sync(config: Config, state: State, client: Client, proposals: Proposals | undefined,
                    input: ReturnType<typeof read>, previous: Saved | undefined, clock: () => number, refused: () => void) {
  const { channel, tell, title } = config.todo!;
  const { generated, rows } = input;
  const saved: Saved = previous ?? { canvas: await canvas(client, channel, title), generated, text: `# ${title}`, items: {} };
  const save = () => state.saveTodo(channel, saved);
  saved.generated = generated;
  save();
  const canvas_id = saved.canvas;
  const { content } = z.object({ content: z.string() }).parse(await call(client, 'canvases.getContent', { canvas_id }));
  const { boxes, own } = parse(content, [saved.text ?? '', saved.next ?? '']);
  const now = clock();

  for (const url of rows.keys()) saved.items[url] ??= { told: false, seen: now, askTick: null };
  for (const [url, entry] of Object.entries(saved.items)) {
    const ticked = boxes.get(url);
    // A tick lasts as long as its box is ticked on the canvas, also when its item left the file before the box could go.
    if (!ticked) {
      entry.askTick = null;
      delete entry.tick;
    } else if (rows.get(url)?.kind === 'ask') entry.askTick ??= randomUUID();
    else if (rows.has(url) && generated >= (entry.tick ??= now) + 10 * minute) entry.open = true;
    if (rows.has(url)) entry.seen = now;
    else if (now - entry.seen > 7 * 1440 * minute && !boxes.has(url)) delete saved.items[url];
  }
  // Keep every tick before a Slack error can interrupt the pass.
  save();
  for (const [url, row] of rows) {
    const { askTick } = saved.items[url]!;
    if (row.kind === 'ask' && askTick && !closeAsk(config, proposals, row, askTick, now)) refused();
  }

  const reopen = (url: string) => generated >= (saved.items[url]!.tick ?? Infinity) + 10 * minute;
  const shown = list(config.todo!, rows, (url) =>
    [boxes.get(url) && !reopen(url) ? 'x' : ' ', saved.items[url]!.open ? ', still open' : '']);
  const lines = (text = '') => parts(text).map(key).join('\n');
  if (saved.next || lines(shown) !== lines(saved.text) || [...rows.keys()].some((url) => !boxes.has(url) || reopen(url))) {
    // Kept until a write is confirmed: a failed one may have reached the canvas, and its lines aren't the reader's.
    saved.next = [...new Set([...parts(saved.next ?? ''), ...parts(shown)])].join('\n');
    save();
    // The list of a release before 2027 goes as a whole. Slack's version history keeps it.
    const kept = previous && previous.text === undefined ? '' : own;
    // Without a section ID Slack replaces the whole canvas, in one step.
    await call(client, 'canvases.edit', { canvas_id, changes: [{ operation: 'replace',
      document_content: document(kept ? `${shown}\n\n## ${notes}\n\n${kept}` : shown) }] });
    for (const [url, entry] of Object.entries(saved.items)) {
      if (!rows.has(url)) entry.askTick = null;
      else if (reopen(url)) delete entry.tick;
    }
    saved.text = shown;
    delete saved.next;
    save();
    log.info({ event: 'todo_written', items: rows.size, own_lines: kept ? kept.split('\n').length : 0 });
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
    log.warn({ event: 'todo_failed', ...failure(new FixedError('todo_pass_failed', error)) });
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

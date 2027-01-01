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
// Slack may give a quote back as another sign, so a line of ours is known by its letters and digits.
const plain = (text: string) => text.replace(/[^\p{L}\p{N}]+/gu, '');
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
    if (rows.has(entry.item)) throw new TypeError();
    rows.set(entry.item, { ...entry, say: entry.say, url, link: entry.link && (secure(entry.link) ?? null) });
  }
  return { generated, rows };
}

const group = ({ kind, say }: Row) =>
  kind === 'merge' ? 'Merge' : /^(?:Answer|Approve|Choose|Decide|Tell)\b/.test(say) ? 'Approve' : 'Run';
const fence = (commands: string[]) => '```\n' + commands.join('\n') + '\n```';

/** Everything above the reader's own notes. `mark` holds the box and the remark of an item. */
function list({ title, merge }: NonNullable<Config['todo']>, rows: Map<string, Row>, mark: (item: string) => [string, string]) {
  const blocks = [`# ${title}`];
  for (const name of groups) {
    const members = [...rows.values()].filter((row) => group(row) === name);
    if (members.length) blocks.push(`## ${name}`);
    for (const row of members) {
      const [box, remark] = mark(row.item);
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

/** The boxes of known items by their link, and the lines that the reader wrote. */
function parse(markdown: string, { title, merge }: NonNullable<Config['todo']>, items: Saved['items']) {
  // The last three are headings of the list before 2027; they go with the first rewrite.
  const texts = new Set([title, ...groups, paste, empty, merge?.note ?? '', 'To do', 'All merges in one command', 'Done this week']
    .map(plain));
  const known = new Map(Object.entries(items).map(([item, { url }]) => [url ?? `(${item})`, item]));
  const boxes = new Map<string, boolean>();
  const own: string[] = [];
  let ours = true;
  let fenced = false;
  for (const line of markdown.split(/\r?\n/)) {
    const code = line.startsWith('```');
    const text = fenced || code ? '' : plain(line);
    if (code) fenced = !fenced;
    if (text === plain(notes) || (ours && text && texts.has(text))) {
      ours = text !== plain(notes);
      continue;
    }
    if (fenced || code) {
      if (!ours) own.push(line);
      continue;
    }
    const box = /^\s*[-*] \[([ xX])\] /.exec(line)?.[1];
    const item = box && (line.match(/https:\/\/[^\s()<>]+|\([\w.-]+#\d+\)/g) ?? []).map((one) => known.get(one)).find(Boolean);
    if (item) boxes.set(item, boxes.get(item) || box !== ' ');
    else if (line.trim() || (own.length && !ours)) own.push(line);
  }
  if (fenced) throw new TypeError();
  return { boxes, own: own.join('\n').trimEnd() };
}

async function sync(config: Config, state: State, client: Client, proposals: Proposals | undefined,
                    input: ReturnType<typeof read>, previous: Saved | undefined, clock: () => number, refused: () => void) {
  const { channel, tell, title } = config.todo!;
  const { generated, rows } = input;
  const saved: Saved = previous ?? { canvas: await canvas(client, channel, title), generated, items: {} };
  const save = () => state.saveTodo(channel, saved);
  saved.generated = generated;
  save();
  const canvas_id = saved.canvas;
  const { content } = z.object({ content: z.string() }).parse(await call(client, 'canvases.getContent', { canvas_id }));
  const { boxes, own } = parse(content, config.todo!, saved.items);
  const now = clock();

  const reopened = new Set<string>();
  for (const [item, entry] of Object.entries(saved.items)) {
    const row = rows.get(item);
    let ticked = row && boxes.get(item) ? row.kind : undefined;
    // A tick belongs to the issue on the canvas. Another owner can have the same short item name.
    if (ticked === 'ask' && entry.url && entry.url !== row!.url) {
      refused();
      ticked = undefined;
    }
    entry.askTick = ticked === 'ask' ? entry.askTick ?? randomUUID() : null;
    if (ticked !== 'merge') delete entry.tick;
    else if (generated >= (entry.tick ??= now) + 10 * minute) {
      reopened.add(item);
      delete entry.tick;
    }
    if (row) entry.seen = now;
    else if (now - (entry.seen ??= now) > 7 * 1440 * minute && !boxes.has(item)) delete saved.items[item];
  }
  // Keep every tick before a Slack error can interrupt the pass.
  save();
  for (const [item, { askTick }] of Object.entries(saved.items)) {
    if (askTick && !closeAsk(config, proposals, rows.get(item)!, askTick, now)) refused();
  }

  const text = list(config.todo!, rows, () => [' ', '']);
  if (text !== saved.text || reopened.size || [...rows.keys()].some((item) => !boxes.has(item))) {
    const shown = list(config.todo!, rows, (item) => {
      const { tick, askTick } = saved.items[item] ?? {};
      return [tick !== undefined || askTick ? 'x' : ' ', reopened.has(item) ? ', still open' : ''];
    });
    // A link must be known before it is on the canvas, or the next pass takes its line for the reader's own.
    for (const [item, { url }] of rows) saved.items[item] = { told: false, askTick: null, ...saved.items[item], url, seen: now };
    save();
    // Without a section ID Slack replaces the whole canvas, in one step.
    await call(client, 'canvases.edit', { canvas_id, changes: [{ operation: 'replace',
      document_content: document(own ? `${shown}\n\n## ${notes}\n\n${own}` : shown) }] });
    saved.text = text;
    save();
  }

  const pending = [...rows.keys()].filter((item) => saved.items[item]?.told === false);
  const sendAt = clock();
  const hour = Number(new Intl.DateTimeFormat('en', { timeZone: tell.timezone, hour: 'numeric', hourCycle: 'h23' }).format(sendAt));
  if (!pending.length || hour < tell.from_hour || hour >= tell.to_hour ||
    (saved.last !== undefined && sendAt - saved.last < tell.every_minutes * minute)) return;
  for (const item of pending) saved.items[item]!.told = true;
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

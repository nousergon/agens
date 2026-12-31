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
  kind: z.enum(['merge', 'ask']), item: todoItem,
  title: z.string().trim().min(1), url: z.string(),
  command: z.string().min(1).refine((s) => !/[\r\n]/.test(s) && !s.includes('```')).nullable(),
});
type Row = z.infer<typeof row>;
const file = z.object({ generated_utc: z.iso.datetime({ offset: true }), rows: z.array(row) });
const minute = 60_000;
export const todoInterval = 5 * minute;
const open = 'To do';
const merges = 'All merges in one command';
const done = 'Done this week';
const heading = (name: string) => `## ${name}`;
const document = (markdown: string) => ({ type: 'markdown', markdown });
const marker = (item: string) => `(${item})`;

function read(path: string, now: number) {
  const data = file.parse(readJson(path));
  const generated = Date.parse(data.generated_utc);
  if (!(generated <= now && now - generated <= 60 * minute)) throw new TypeError();
  const rows = new Map<string, Row>();
  for (const entry of data.rows) {
    const url = URL.parse(entry.url);
    if (!url || url.protocol !== 'https:' || url.username || url.password) continue;
    if (rows.has(entry.item)) throw new TypeError();
    rows.set(entry.item, { ...entry, url: url.href.replaceAll('(', '%28').replaceAll(')', '%29') });
  }
  return { generated, rows };
}

function line(row: Row) {
  const title = [...row.title.replace(/[\r\n]+/g, ' ')].slice(0, 200).join('')
    .replace(/[\\`*_{}[\]()<>#+.!|~&-]/g, '\\$&');
  return `- [ ] [${title}](${row.url}) ${marker(row.item)}`;
}

function closeAsk(config: Config, store: Proposals | undefined, row: Row, task: string, tick: string, now: number) {
  const url = new URL(row.url);
  const [, owner, name, number] = /^\/([^/]+)\/([^/]+)\/issues\/(\d+)\/?$/.exec(url.pathname) ?? [];
  const action: Action = { kind: 'github_issue_edit', repo: `${owner}/${name}`, number: Number(number),
    state: 'closed', reason: 'completed' };
  const rules = config.approvals;
  // A tick belongs to the displayed issue. Two owners can have the same short item name.
  if (!task.endsWith(`](${row.url}) ${marker(row.item)}`) || !store || !rules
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
  const created = await call(client, 'conversations.canvases.create', { channel_id: channel,
    document_content: document([heading(open), heading(done)].join('\n')) });
  return canvasId.parse(created.canvas_id);
}

function sections(markdown: string) {
  const headers = new Set<string>();
  const tasks = new Map<string, string>();
  const dates = new Map<string, string>();
  const duplicates = new Set<string>();
  let section = '';
  let code: string | undefined;
  let fenced = false;
  let commandBlock = false;
  for (const line of markdown.split(/\r?\n/)) {
    if (line.startsWith('```')) {
      fenced = !fenced;
      commandBlock = fenced && section === merges && code === undefined;
      if (commandBlock) code = '';
      continue;
    }
    if (fenced) {
      if (commandBlock) code = code ? code + '\n' + line : line;
      continue;
    }
    const title = /^#{1,6} (.+)$/.exec(line)?.[1];
    if (title) {
      section = title;
      headers.add(title);
      continue;
    }
    const match = /^- \[([ x])\] .+ \(([^()]+)\)(?:, still open| (\d{4}-\d\d-\d\d))?$/.exec(line);
    if (!match || !todoItem.safeParse(match[2]).success) continue;
    const item = match[2]!;
    if (section === open) {
      if (tasks.has(item)) duplicates.add(item);
      tasks.set(item, line);
    } else if (section === done && match[3]) {
      if (dates.has(item)) duplicates.add(item);
      dates.set(item, match[3]);
    }
  }
  if (fenced) throw new TypeError();
  return { headers, tasks, dates, duplicates, code };
}

async function sync(config: Config, state: State, client: Client, proposals: Proposals | undefined,
                    input: ReturnType<typeof read>, previous: ReturnType<State['todo']>, clock: () => number,
                    warn: (event: 'todo_section_unresolved' | 'todo_close_refused') => void) {
  const { channel, tell } = config.todo!;
  const { generated, rows } = input;
  const saved: NonNullable<typeof previous> = previous ?? { canvas: await canvas(client, channel), generated, items: {} };
  const save = () => state.saveTodo(channel, saved);
  saved.generated = generated;
  save();
  const canvas_id = saved.canvas;
  const result = await call(client, 'canvases.getContent', { canvas_id });
  const content = result.document_content ?? result.content ?? result.markdown;
  const markdown = typeof content === 'string' ? content : z.object({ markdown: z.string() }).parse(content).markdown;
  const { headers, tasks, dates, duplicates, code } = sections(markdown);
  const now = clock();
  const edit = async (operation: 'insert_at_start' | 'insert_after' | 'delete' | 'replace', id?: string, text?: string) => {
    if (operation !== 'insert_at_start' && !id) throw new TypeError();
    await call(client, 'canvases.edit', { canvas_id, changes: [{ operation, section_id: id,
      document_content: text === undefined ? undefined : document(text) }] });
  };
  const lookup = async (contains_text: string, header = false, moving?: string) => {
    const response = await call(client, 'canvases.sections.lookup', { canvas_id,
      criteria: { contains_text, ...(header && { section_types: ['any_header'] }) } });
    const ids = z.array(z.object({ id: z.string().min(1) })).parse(response.sections);
    // Only the original section recorded before our own interrupted move can disambiguate two copies.
    if (moving && ids.length === 2 && ids.some(({ id }) => id === moving)) return moving;
    if (ids.length === 1 && !moving) return ids[0]!.id;
    warn('todo_section_unresolved');
  };
  const insert = async (title: string, text: string) => {
    const id = await lookup(title, true);
    if (id) await edit('insert_after', id, text);
    return !!id;
  };
  // Persist every observed tick and untick before a Slack error can interrupt another item's move.
  for (const [item, task] of tasks) {
    if (!rows.has(item) && !saved.items[item]) continue;
    const entry = saved.items[item] ??= { told: true, askTick: null };
    if (duplicates.has(item) || (dates.has(item) && !entry.moving)) {
      duplicates.add(item);
      warn('todo_section_unresolved');
      continue;
    }
    const checked = task.startsWith('- [x]') && rows.get(item)?.kind;
    if (checked === 'ask') entry.askTick ??= randomUUID();
    else entry.askTick = null;
    if (checked === 'merge') entry.tick ??= now;
    else delete entry.tick;
  }
  save();

  // Complete either direction of an interrupted move before acting on a newer snapshot.
  for (const item of tasks.keys()) {
    const entry = saved.items[item];
    if (!entry?.moving || !dates.has(item) || duplicates.has(item)) continue;
    const id = await lookup(marker(item), false, entry.moving.id);
    if (!id) {
      duplicates.add(item);
      continue;
    }
    await edit('delete', id);
    if (entry.moving.fromDone) dates.delete(item);
    else tasks.delete(item);
    delete entry.moving;
    save();
  }

  const move = async (item: string, destination: typeof open | typeof done, text: string) => {
    const id = await lookup(marker(item));
    if (!id) return false;
    const entry = saved.items[item]!;
    entry.moving = { id, fromDone: destination === open };
    save();
    if (!await insert(destination, text)) {
      delete entry.moving;
      save();
      return false;
    }
    await edit('delete', id);
    delete entry.moving;
    save();
    return true;
  };
  if (!headers.has(done)) await edit('insert_at_start', undefined, heading(done));
  if (!headers.has(open)) await edit('insert_at_start', undefined, heading(open));

  async function updateCommands() {
    const commands = [...rows.values()].flatMap(({ command }) => command ? [command] : []).join('\n');
    const block = '```\n' + commands + '\n```';
    if (code && code !== commands) {
      const id = await lookup(code.split('\n')[0]!);
      if (!id) return;
      await edit(commands ? 'replace' : 'delete', id, commands ? block : undefined);
    }
    if (commands && !headers.has(merges)) {
      const last = [...tasks.keys()].at(-1);
      const id = last ? await lookup(marker(last)) : await lookup(open, true);
      if (id) {
        await edit('insert_after', id, heading(merges));
        await insert(merges, block);
      }
    } else if (commands && !code) await insert(merges, block);
    else if (!commands && headers.has(merges)) {
      const id = await lookup(merges, true);
      if (id) await edit('delete', id);
    }
  }
  await updateCommands();

  const date = new Date(now).toISOString().slice(0, 10);
  for (const [item, task] of tasks) {
    const entry = saved.items[item];
    if (!entry || duplicates.has(item)) continue;
    const row = rows.get(item);
    if (!row) {
      const ticked = task.replace('- [ ]', '- [x]').replace(/, still open$/, '');
      await move(item, done, `${ticked} ${date}`);
    } else if (entry.askTick) {
      if (await lookup(marker(item)) && !closeAsk(config, proposals, row, task, entry.askTick, now)) warn('todo_close_refused');
    } else if (entry.tick !== undefined && generated >= entry.tick + 10 * minute) {
      const id = await lookup(marker(item));
      if (id) {
        await edit('replace', id, line(row) + ', still open');
        delete entry.tick;
      }
    }
  }
  for (const [item, day] of dates) {
    if (!saved.items[item] || tasks.has(item)) continue;
    if (duplicates.has(item)) {
      warn('todo_section_unresolved');
      continue;
    }
    if (rows.has(item)) continue;
    if (!(Date.parse(date) - Date.parse(day) > 7 * 86_400_000)) continue;
    const id = await lookup(marker(item));
    if (id) await edit('delete', id);
  }
  save();
  for (const row of [...rows.values()].reverse()) {
    if (tasks.has(row.item) || duplicates.has(row.item)) continue;
    if (dates.has(row.item) && !saved.items[row.item]) {
      warn('todo_section_unresolved');
      continue;
    }
    const entry = saved.items[row.item] ??= { told: false, askTick: null };
    delete entry.tick;
    entry.askTick = null;
    save();
    const text = line(row);
    const added = dates.has(row.item) ? await move(row.item, open, text) : await insert(open, text);
    if (added) tasks.set(row.item, text);
  }

  const pending = [...rows.keys()].filter((item) =>
    tasks.has(item) && !duplicates.has(item) && saved.items[item]?.told === false);
  const sendAt = clock();
  const hour = Number(new Intl.DateTimeFormat('en', { timeZone: tell.timezone, hour: 'numeric', hourCycle: 'h23' }).format(sendAt));
  if (!pending.length || hour < tell.from_hour || hour >= tell.to_hour ||
    (saved.last !== undefined && sendAt - saved.last < tell.every_minutes * minute)) return;
  for (const item of pending) saved.items[item]!.told = true;
  saved.last = sendAt;
  save();
  const mentions = [...new Set(tell.users)].map((user) => `<@${user}>`).join(' ');
  const link = `<https://slack.com/docs/${config.workspace}/${canvas_id}|To do>`;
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
    await sync(config, state, client, proposals, input, previous, clock, (event) => {
      partial = true;
      log.warn({ event });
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

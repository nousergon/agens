import { DatabaseSync } from 'node:sqlite';
import type { WebClient } from '@slack/web-api';
import { z } from 'zod';
import { readJson } from './config.js';
import type { Config } from './config.js';
import { failure, FixedError } from './errors.js';
import { log } from './runtime.js';
import { todoItem } from './state.js';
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
const pasteSome = 'Paste this to merge those that have a command';
const noCommand = 'These have no command to paste. Merge each on its page.';
const empty = 'Nothing to do right now';
const footer = 'This page is rewritten by a program. Keep notes elsewhere.'
const document = (markdown: string) => ({ type: 'markdown', markdown });

/** An address that can't be used refuses the whole file: without its page or its download, an item can't be acted on. */
function secure(address: string) {
  const url = new URL(address);
  if (url.protocol !== 'https:' || url.username || url.password) throw new TypeError();
  return url.href.replaceAll('(', '%28').replaceAll(')', '%29');
}

function read(path: string, now: number) {
  const data = file.parse(readJson(path));
  const generated = Date.parse(data.generated_utc);
  if (!(generated <= now && now - generated <= 60 * minute)) throw new TypeError();
  const rows = new Map<string, Row>();
  for (const entry of data.rows) {
    const url = secure(entry.url);
    const link = entry.link === null ? null : secure(entry.link);
    if (entry.say === null) continue;
    // Its page without the spot on it. A short item name isn't enough, because two owners may use the same one.
    const { origin, pathname } = new URL(url);
    const key = origin + pathname;
    if (rows.has(key)) throw new TypeError();
    rows.set(key, { ...entry, say: entry.say, url, link });
  }
  return { generated, rows };
}

const group = ({ kind, command }: Row) => kind === 'merge' ? 'Merge' : command ? 'Run' : 'Approve';
const fence = (commands: string[]) => '```\n' + commands.join('\n') + '\n```';

/** The whole page. */
function list({ title, merge }: NonNullable<Config['todo']>, rows: Map<string, Row>) {
  const blocks = [`# ${title}`];
  for (const name of groups) {
    const members = [...rows.values()].filter((row) => group(row) === name);
    if (members.length) blocks.push(`## ${name}`);
    for (const row of members) {
      const say = row.say.replace(/[\\`*_{}[\]<>#|~&$]/g, '\\$&');
      blocks.push(`- [${say}](${row.url})${row.link ? ` ([open it](${row.link}))` : ''}`);
      if (name !== 'Merge' && row.command) blocks.push(fence([row.command]));
    }
    if (name !== 'Merge') continue;
    // The shared command gets no owner, so it takes only the pull requests of the owner that it is for.
    const shared = new Map(merge && members.flatMap((row) => {
      const [, owner, repository, number] = /^https:\/\/github\.com\/([^/]+)\/([\w.-]+)\/pull\/(\d+)(?:[?#]|$)/.exec(row.url) ?? [];
      return owner?.toLowerCase() === merge.owner.toLowerCase() ? [[row, `${repository}/${number}`]] : [];
    }));
    const others = members.filter((row) => !shared.has(row)).flatMap(({ command }) => command ?? []);
    const commands = [...merge && shared.size ? [[merge.command, ...shared.values()].join(' ')] : [], ...others];
    const all = shared.size + others.length === members.length;
    if (commands.length) blocks.push(`### ${all ? paste : pasteSome}`, fence(commands));
    else if (members.length) blocks.push(noCommand);
    if (merge && shared.size) blocks.push(merge.note);
  }
  if (blocks.length === 1) blocks.push(`## ${empty}`);
  blocks.push(footer);
  // Items in a row are one list. A list that is cut by blank lines looks torn.
  return blocks.join('\n\n').replace(/^(- .*)\n\n(?=- )/gm, '$1\n');
}

type Client = Pick<WebClient, 'apiCall'>;
async function call(client: Client, method: string, args: Record<string, unknown>) {
  const result = await client.apiCall(method, args);
  if (result.ok !== true) throw new FixedError('todo_pass_failed', { data: result });
  return z.looseObject({}).parse(result);
}

type Saved = NonNullable<ReturnType<State['todo']>>;
async function sync(config: Config, state: State, client: Client, { generated, rows }: ReturnType<typeof read>,
                    previous: Saved | undefined, clock: () => number) {
  const { canvas, channel, tell, title } = config.todo!;
  const saved: Saved = { text: '', told: {}, ...previous, canvas, generated };
  if (previous?.canvas !== canvas) saved.text = '';
  const save = () => state.saveTodo(saved);
  save();
  const text = list(config.todo!, rows);
  if (text !== saved.text) {
    saved.text = '';
    save();
    // Without a section ID Slack replaces the whole canvas, in one step.
    await call(client, 'canvases.edit', { canvas_id: canvas, changes: [{ operation: 'replace', document_content: document(text) }] });
    saved.text = text;
  }
  const now = clock();
  for (const [key, seen] of Object.entries(saved.told)) {
    if (rows.has(key)) saved.told[key] = now;
    else if (now - seen > 7 * 1440 * minute) delete saved.told[key];
  }
  save();

  const pending = [...rows.keys()].filter((key) => saved.told[key] === undefined);
  const sendAt = clock();
  const hour = Number(new Intl.DateTimeFormat('en', { timeZone: tell.timezone, hour: 'numeric', hourCycle: 'h23' }).format(sendAt));
  if (!pending.length || hour < tell.from_hour || hour >= tell.to_hour ||
    (saved.last !== undefined && sendAt - saved.last < tell.every_minutes * minute)) return;
  for (const key of pending) saved.told[key] = sendAt;
  saved.last = sendAt;
  save();
  const mentions = [...new Set(tell.users)].map((user) => `<@${user}>`).join(' ');
  const link = `<https://slack.com/docs/${config.workspace}/${canvas}|${title}>`;
  await call(client, 'chat.postMessage', { channel, text: `${mentions} ${pending.length} new · ${link}`,
    unfurl_links: false, unfurl_media: false });
}

const running = new WeakSet<State>();
export async function todoPass(config: Config, state: State, client: Client, clock = Date.now) {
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
    const previous = state.todo();
    let input;
    try {
      input = read(items_path, clock());
      if (previous && input.generated < previous.generated) throw new TypeError();
    } catch (error) {
      state.recordTodoPass(channel, clock(), 'skipped');
      log.warn({ event: 'todo_skipped', ...failure(new FixedError('todo_file_invalid', error)) });
      return;
    }
    await sync(config, state, client, input, previous, clock);
    state.recordTodoPass(channel, clock(), 'finished');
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

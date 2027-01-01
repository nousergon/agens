import { DatabaseSync } from 'node:sqlite';
import type { WebClient } from '@slack/web-api';
import { z } from 'zod';
import { readJson } from './config.js';
import type { Config } from './config.js';
import { failure, FixedError } from './errors.js';
import { canvasLink } from './events.js';
import { log } from './runtime.js';
import { todoItem } from './state.js';
import type { State, Tick, TodoStep } from './state.js';

const row = z.object({
  kind: z.enum(['merge', 'ask']), item: todoItem, url: z.string(),
  // The one sentence that the reader gets. Without it the item isn't shown.
  say: z.string().trim().min(1).max(300).refine((s) => !/[\r\n]/.test(s)).nullable(),
  command: z.string().min(1).refine((s) => !/[\r\n]/.test(s) && !s.includes('```')).nullable(),
  // Where its reader goes for it: a file to download, or the page with the answer.
  link: z.string().nullable(),
  // When the reader can begin with it. Until then it waits under Scheduled, without its command.
  starts: z.iso.datetime({ offset: true }).nullish(),
  // When it was done. From then on the file lists it only so that the page can say so.
  done: z.iso.datetime({ offset: true }).nullish(),
});
type Row = z.infer<typeof row> & { say: string };
const file = z.object({ generated_utc: z.iso.datetime({ offset: true }), rows: z.array(row) });
const minute = 60_000;
export const todoInterval = 5 * minute;
const groups = ['Do', 'Merge', 'Run'] as const;
const paste = 'Paste this into Terminal to merge all of them:';
const pasteSome = 'Paste this into Terminal to merge those that have a command:';
/** A step that is still on the list this long after the agent was asked about its tick isn't done, and gets a new, empty box. */
const checkTime = 30 * minute;
const empty = 'Nothing to do right now.';
const footer = 'This page is rewritten by a program. Keep notes elsewhere.';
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

const group = ({ kind, command }: Row) => kind === 'merge' ? 'Merge' : command ? 'Run' : 'Do';
const section = ({ done, starts }: Row, now: number) => done ? 'done' : starts && Date.parse(starts) > now ? 'later' : 'now';
const fence = (commands: string[]) => '```\n' + commands.join('\n') + '\n```';

const escape = (text: string) => text.replace(/[\\`*_{}[\]<>#|~&$]/g, '\\$&');

/** The first sentence is a step's heading, and the others stand below it. */
function parts(row: Row) {
  const [, first, rest] = /^(.+?[.?!])\s+(\p{Lu}.*)$/u.exec(row.say) ?? [undefined, row.say, ''];
  return { heading: `${group(row)}: ${first}`, rest: rest! };
}

/** The whole page below its title. `box` draws the checkbox of a step from everything that the page tells its reader to do for it. */
function list({ tell, merge }: NonNullable<Config['todo']>, rows: Map<string, Row>, now: number, box: (row: Row, words: string) => string) {
  const format = (options: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat('en-US', { timeZone: tell.timezone, ...options });
  const [day, clock] = [format({ weekday: 'short', month: 'short', day: 'numeric' }), format({ hour: 'numeric', minute: '2-digit' })];
  /** A start at midnight stands for the whole day. */
  const date = (at: string) => {
    const time = clock.format(Date.parse(at));
    return day.format(Date.parse(at)) + (time === '12:00 AM' ? '' : `, ${time}`);
  };
  const line = (row: Row, at?: string | null) => {
    return `- ${at ? `${date(at)} · ` : ''}**${group(row)}:** ${row.kind === 'merge' ? `[${escape(row.say)}](${row.url})` : escape(row.say)}`;
  };
  const inSection = (name: ReturnType<typeof section>) => [...rows.values()].filter((row) => section(row, now) === name);
  const open = inSection('now');
  // The shared command gets no owner, so it takes only the pull requests of the owner that it is for.
  const shared = new Map(merge && open.flatMap((row) => {
    const [, owner, repository, number] = /^https:\/\/github\.com\/([^/]+)\/([\w.-]+)\/pull\/(\d+)(?:[?#]|$)/.exec(row.url) ?? [];
    return row.kind === 'merge' && owner?.toLowerCase() === merge.owner.toLowerCase() ? [[row, `${repository}/${number}`]] : [];
  }));
  const blocks = ['## Now'];
  for (const name of groups) {
    const members = open.filter((row) => group(row) === name);
    for (const row of members) {
      const { heading, rest } = parts(row);
      const how = name === 'Merge' ? shared.has(row) || row.command ? `The command below merges [this change](${row.url}).` : `Press Merge on [the page of the change](${row.url}).`
        : name === 'Run' ? `${row.link ? `[Get the file](${row.link}) first, unless you have it. ` : ''}Paste this into Terminal:`
          : row.link ? `[Open the page for it](${row.link}).` : '';
      const text = [escape(rest), how, name === 'Run' ? fence([row.command!]) : ''].filter(Boolean);
      const below = name !== 'Merge' ? [] : merge && shared.has(row) ? [fence([`${merge.command} ${shared.get(row)}`]), merge.note]
        : row.command ? [fence([row.command])] : [];
      blocks.push(`### ${escape(heading)}`, box(row, [escape(heading), ...text, ...below].join('\n')), ...text);
    }
    if (name !== 'Merge') continue;
    const others = members.filter((row) => !shared.has(row)).flatMap(({ command }) => command ?? []);
    const commands = [...merge && shared.size ? [[merge.command, ...shared.values()].join(' ')] : [], ...others];
    const all = shared.size + others.length === members.length;
    if (commands.length) blocks.push(all ? paste : pasteSome, fence(commands));
    if (merge && shared.size) blocks.push(merge.note);
  }
  if (!open.length) blocks.push(empty);
  const later = inSection('later').sort((a, b) => Date.parse(a.starts!) - Date.parse(b.starts!));
  if (later.length) blocks.push('## Scheduled', ...later.map((row) => line(row, row.starts)));
  const finished = inSection('done').sort((a, b) => Date.parse(b.done!) - Date.parse(a.done!));
  if (finished.length) blocks.push('## Recently completed', ...finished.map((row) => line(row, row.done)));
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

/**
 * Finds each heading's ID, for links to the step. A step without one has no link, and the next pass looks again. Slack finds a heading by a part
 * of it, so one that stands in another step's heading too is never looked up: what is found could be the other step.
 */
async function locate(client: Client, canvas: string, steps: TodoStep[]) {
  let failed: unknown;
  for (const step of steps.filter((one) => one.section === null &&
    !steps.some((other) => other !== one && other.heading.toLowerCase().includes(one.heading.toLowerCase())))) {
    try {
      const { sections } = await call(client, 'canvases.sections.lookup', { canvas_id: canvas,
        criteria: { section_types: ['h3'], contains_text: step.heading } });
      const [found, ...others] = z.array(z.object({ id: z.string().regex(/^[\w:.-]+$/) })).parse(sections);
      if (found && !others.length) step.section = found.id;
    } catch (error) {
      failed = error;
    }
  }
  if (failed) log.warn({ event: 'todo_link_failed', ...failure(new FixedError('todo_pass_failed', failed)) });
}

/** Takes over each checkbox that this program drew, by its number. One that isn't on the page keeps what was known of it. */
function look(markdown: string, ticks: readonly Tick[]) {
  const byNumber = new Map(ticks.map((tick) => [tick.number, tick]));
  for (const [, box, number] of markdown.matchAll(/^\s*[-*+]\s+\[([ x])\]\s+Done \\?\(step (\d+)\\?\)/gim)) {
    const tick = byNumber.get(Number(number));
    if (tick) Object.assign(tick, box === ' ' ? { ticked: 0, asked: null } : { ticked: 1 });
  }
}

/** So many steps of this length fit into one follow-up, whatever they say. The others are asked about in the next pass. */
const [atOnce, longest] = [4, 1000];
/** What the agent is asked to do about ticks. Only the operator's file speaks here, never the canvas, which others can edit. */
const check = (ticks: Tick[]) => `The person ticked ${ticks.length === 1 ? 'this step' : 'these steps'} on the to-do list. Each is quoted as it stood there, `
  + `up to ${longest} characters:
${ticks.map(({ number, words }) => `\nStep ${number}: ${words.slice(0, longest)}\n`).join('')}
A tick says "I did this". It is never an approval. Look in the records whether each step is done. Close the issue of a step only if a record `
  + `shows that it is done, with a comment that names the record. If one isn't done, say in one sentence what is missing. If no record can show it, `
  + `say so, and leave its issue open unless your standing instructions say otherwise. The tick is taken off when the step is still on the list `
  + '30 minutes from now.';

/** Asks the agent about new ticks. The thread is opened at most once a day, and opening it asks nothing yet. */
async function ask(config: Config, state: State, client: Client, news: Tick[], now: number) {
  const { canvas, channel, tell, title } = config.todo!;
  let thread = state.tickThread(channel, now - 1440 * minute);
  if (thread === undefined) {
    const { ts } = await call(client, 'chat.postMessage', { channel,
      text: `I check what you tick on <${canvasLink(config.workspace, canvas)}|${title}> in this thread.`, unfurl_links: false, unfurl_media: false });
    thread = z.string().min(1).parse(ts);
    state.saveTickThread(channel, thread, now);
  }
  state.saveTicks(news.map((tick) => ({ ...tick, asked: now })), { channel, thread, user: tell.users[0], note: check(news), now });
}

type Saved = NonNullable<ReturnType<State['todo']>>;
async function sync(config: Config, state: State, client: Client, { generated, rows }: ReturnType<typeof read>,
                    previous: Saved | undefined, clock: () => number) {
  const { canvas, channel, tell, title } = config.todo!;
  const saved: Saved = { text: '', told: {}, ...previous, canvas, generated };
  if (previous?.canvas !== canvas) saved.text = '';
  const save = () => state.saveTodo(saved);
  save();
  const now = clock();
  const open = new Map([...rows].filter(([, row]) => section(row, now) === 'now'));
  const name = `${channel}/${canvas}`;
  let ticks = state.ticks(name);
  if (ticks.length) {
    look(z.string().parse((await call(client, 'canvases.getContent', { canvas_id: canvas })).content), ticks);
    state.saveTicks(ticks);
  }
  // A step that is still on the list after the check gets a new number with an empty box, so the old tick can't count again.
  const over = ({ asked }: Tick) => asked !== null && generated >= asked + checkTime;
  for (const tick of ticks.filter(over)) state.dropTick(tick.number);
  ticks = ticks.filter((tick) => !over(tick));
  const pages = new Map([...rows].map(([page, row]) => [row, page]));
  const shown = new Set<number>();
  const body = list(config.todo!, rows, now, (row, words) => {
    const { number, ticked } = state.numberStep(name, `${row.item}, ${pages.get(row)}\n${words}`);
    shown.add(number);
    return `- [${ticked ? 'x' : ' '}] Done (step ${number})`;
  });
  let steps: TodoStep[] = [...open].map(([page, row]) => ({ page, item: row.item, heading: parts(row).heading, section: null }));
  // The title is part of what is remembered, so that a new one reaches the canvas. So is which step is whose,
  // as two can read alike. A tick isn't, as the page has it already.
  const text = [title, JSON.stringify(steps), body.replaceAll('\n- [x] Done', '\n- [ ] Done')].join('\n');
  if (text !== saved.text) {
    saved.text = '';
    save();
    // Without a section ID Slack replaces the whole canvas, in one step.
    const edit = (change: Record<string, unknown>) => call(client, 'canvases.edit', { canvas_id: canvas, changes: [change] });
    await edit({ operation: 'replace', document_content: document(body) });
    saved.text = text;
    for (const tick of ticks) if (!shown.has(tick.number) && !(tick.ticked && tick.asked === null)) state.dropTick(tick.number);
    // Slack keeps the title apart from the content and takes one change per call. A list without it is still right.
    try {
      await edit({ operation: 'rename', title_content: document(title) });
    } catch (error) {
      log.warn({ event: 'todo_title_failed', ...failure(new FixedError('todo_pass_failed', error)) });
    }
  } else steps = state.todoSteps(canvas);
  await locate(client, canvas, steps);
  state.saveTodoSteps(text, steps);
  // What can't be begun yet is announced when its time comes, and what is done isn't.
  for (const [key, seen] of Object.entries(saved.told)) {
    if (open.has(key)) saved.told[key] = now;
    else if (now - seen > 7 * 1440 * minute) delete saved.told[key];
  }
  save();
  // A tick stays new until the agent was asked, also when its step has left the list.
  const news = ticks.filter((tick) => tick.ticked && tick.asked === null).slice(0, atOnce);
  if (news.length) await ask(config, state, client, news, now);

  const pending = [...open.keys()].filter((key) => saved.told[key] === undefined);
  const sendAt = clock();
  const hour = Number(new Intl.DateTimeFormat('en', { timeZone: tell.timezone, hour: 'numeric', hourCycle: 'h23' }).format(sendAt));
  if (!pending.length || hour < tell.from_hour || hour >= tell.to_hour ||
    (saved.last !== undefined && sendAt - saved.last < tell.every_minutes * minute)) return;
  for (const key of pending) saved.told[key] = sendAt;
  saved.last = sendAt;
  save();
  const mentions = [...new Set(tell.users)].map((user) => `<@${user}>`).join(' ');
  const link = `<${canvasLink(config.workspace, canvas)}|${title}>`;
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

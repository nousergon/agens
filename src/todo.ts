import { DatabaseSync } from 'node:sqlite';
import type { WebClient } from '@slack/web-api';
import { z } from 'zod';
import { readJson } from './config.js';
import type { Config } from './config.js';
import { failure, FixedError } from './errors.js';
import { canvasLink, escape as plain } from './events.js';
import { log } from './runtime.js';
import { stepTick, todoItem } from './state.js';
import type { Question, State, Tick, TodoStep } from './state.js';
import { box, fitting, look, note, unticked } from './ticks.js';

const short = z.string().max(300);
const sentence = z.string().trim().min(1).pipe(short.regex(/^[^\r\n]+$/)).nullish();
const row = z.object({
  kind: z.enum(['merge', 'ask']), item: todoItem, url: z.string(),
  // The one sentence that the reader gets. Without it the item's title stands there, so that nothing that waits is hidden.
  say: sentence,
  agent: z.boolean().optional(),
  back: short.regex(/^[^\r\n\v\f\u0085\u2028\u2029]+$/).pipe(z.string().trim().min(1)).nullish(),
  title: z.string().trim().min(1).nullish(),
  command: z.string().min(1).refine((s) => !/[\r\n]/.test(s) && !s.includes('```')).nullable(),
  // What stands still until its reader did it. Without it the item can wait, and nobody is called for it.
  holds: sentence,
  // Where its reader goes for it: a file to download, or the page with the answer.
  link: z.string().nullable(),
  // When the reader can begin with it. Until then it waits under Scheduled, without its command.
  starts: z.iso.datetime({ offset: true }).nullish(),
  // When it was done. From then on the file lists it only so that the page can say so.
  done: z.iso.datetime({ offset: true }).nullish(),
});
type Row = z.infer<typeof row> & { say: string };
type Todo = NonNullable<Config['todo']>;
const file = z.object({ generated_utc: z.iso.datetime({ offset: true }), rows: z.array(row) });
const minute = 60_000;
export const todoInterval = 5 * minute;
const groups = ['Do', 'Merge', 'Run'] as const;
/** A step that is still on the list this long after the agent was asked about its tick isn't done, and gets new, empty checkboxes. */
const checkTime = 30 * minute;
/** Slack cuts a message at 40,000 characters. */
const callLength = 39_000;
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
    // Its page without the spot on it. A short item name isn't enough, because two owners may use the same one.
    const { origin, pathname } = new URL(url);
    const key = origin + pathname;
    if (rows.has(key)) throw new TypeError();
    rows.set(key, { ...entry, say: entry.say ?? (entry.title ?? entry.item).replace(/\s+/g, ' ').slice(0, 300), url, link });
  }
  return { generated, rows };
}

const group = ({ kind, command }: Row) => kind === 'merge' ? 'Merge' : command ? 'Run' : 'Do';
const section = ({ done, agent, starts }: Row, now: number) => done ? 'done' : agent ? 'agent' : starts && Date.parse(starts) > now ? 'later' : 'now';
const fence = (commands: string[]) => '```\n' + commands.join('\n') + '\n```';

const escape = (text: string) => text.replace(/[\\`*_{}[\]<>#|~&$]/g, '\\$&');

/** The first sentence is a step's heading, and the others stand below it. */
function parts(row: Row) {
  const [, first, rest] = /^(.+?[.?!])\s+(\p{Lu}.*)$/u.exec(row.say) ?? [undefined, row.say, ''];
  return { first: first!, rest: rest! };
}

/** All merges that commands can do are one step: one pair of checkboxes, with the commands right below it. */
function together({ merge }: Todo, open: Row[]) {
  // The shared command gets no owner, so it takes only the pull requests of the owner that it is for.
  const shared = new Map(merge && open.flatMap((row) => {
    const [, owner, repository, number] = /^https:\/\/github\.com\/([^/]+)\/([\w.-]+)\/pull\/(\d+)(?:[?#]|$)/.exec(row.url) ?? [];
    return row.kind === 'merge' && owner?.toLowerCase() === merge.owner.toLowerCase() ? [[row, `${repository}/${number}`]] : [];
  }));
  const rows = open.filter((row) => row.kind === 'merge' && (shared.has(row) || row.command));
  return { rows, heading: `Merge ${rows.length} change${rows.length === 1 ? '' : 's'}`, note: shared.size ? merge!.note : undefined,
    commands: [...shared.size ? [[merge!.command, ...shared.values()].join(' ')] : [], ...rows.flatMap((row) => shared.has(row) ? [] : row.command!)] };
}

const repair = ({ back }: Row) => back ? `Repaired: ${escape(back)}` : '';

/** The whole page below its title. `draw` gives the checkboxes of a step from everything that the page tells its reader to do for it. */
function list(todo: Todo, rows: Map<string, Row>, now: number, page: (row: Row) => string, draw: (words: string, steps: Row[]) => string) {
  const { tell } = todo;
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
  const merges = together(todo, open);
  const blocks = ['## Now'];
  for (const name of groups) {
    if (name === 'Merge' && merges.rows.length) {
      const changes = merges.rows.map((row) => {
        const { first, rest } = parts(row);
        return [`- [${escape(first)}](${row.url})`, escape(rest), repair(row)].filter(Boolean).join(' ');
      });
      const how = ['Paste this into Terminal:', fence(merges.commands), ...merges.note ? [merges.note] : []];
      blocks.push(`### ${merges.heading}`, ...[draw([merges.heading, ...how, ...changes].join('\n'), merges.rows), ...how, ...changes].filter(Boolean));
    }
    for (const row of open.filter((row) => group(row) === name && !merges.rows.includes(row))) {
      const { first, rest } = parts(row);
      const heading = escape(`${name}: ${first}`);
      const how = name === 'Merge' ? `Press Merge on [the page of the change](${row.url}).`
        : name === 'Run' ? `${row.link ? `[Get the file](${row.link}) first, unless you have it. ` : ''}Paste this into Terminal:`
          : row.link ? `[Open the page for it](${row.link}).` : '';
      const text = [repair(row), escape(rest), how, name === 'Run' ? fence([row.command!]) : ''].filter(Boolean);
      blocks.push(`### ${heading}`, ...[draw([`${row.item}, ${page(row)}`, heading, ...text].join('\n'), [row]), ...text].filter(Boolean));
    }
  }
  if (!open.length) blocks.push(empty);
  const agents = inSection('agent');
  if (agents.length) blocks.push('## An agent is on it', ...agents.map((row) => line(row)));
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
 * of it, so one that stands in another step's heading too is never looked up: what is found could be the other step. The changes of the one
 * step for all merges share its heading, `merges`.
 */
async function locate(client: Client, canvas: string, steps: TodoStep[], merges: string) {
  let failed: unknown;
  const headings = [steps.filter(({ heading }) => heading === merges), ...steps.filter(({ heading }) => heading !== merges).map((step) => [step])];
  for (const [step, ...more] of headings) {
    if (!step || step.section !== null || headings.some(([other]) =>
      other && other !== step && other.heading.toLowerCase().includes(step.heading.toLowerCase()))) continue;
    try {
      const { sections } = await call(client, 'canvases.sections.lookup', { canvas_id: canvas,
        criteria: { section_types: ['h3'], contains_text: step.heading } });
      const [found, ...others] = z.array(z.object({ id: z.string().regex(/^[\w:.-]+$/) })).parse(sections);
      if (found && !others.length) for (const one of [step, ...more]) one.section = found.id;
    } catch (error) {
      failed = error;
    }
  }
  if (failed) log.warn({ event: 'todo_link_failed', ...failure(new FixedError('todo_pass_failed', failed)) });
}

/** Asks the agent what waits. The thread is opened at most once a day, and opening it asks nothing yet. */
async function ask(config: Config, state: State, client: Client, questions: Question[], clock: () => number) {
  const { canvas, channel, tell, title } = config.todo!;
  let thread = state.tickThread(channel, clock() - 1440 * minute);
  if (thread === undefined) {
    const { ts } = await call(client, 'chat.postMessage', { channel,
      text: `I check what you tick on <${canvasLink(config.workspace, canvas)}|${title}> in this thread.`, unfurl_links: false, unfurl_media: false });
    thread = z.string().min(1).parse(ts);
    state.saveTickThread(channel, thread, clock());
  }
  state.askQuestions(questions, { channel, thread, user: tell.users[0], note: note(questions), now: clock() });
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
  const ticks = state.ticks();
  if (ticks.length) {
    look(z.string().parse((await call(client, 'canvases.getContent', { canvas_id: canvas })).content), ticks);
  }
  const agents = new Map<string, string | null>();
  for (const [page, row] of rows) {
    agents.set(page, row.agent ? `${row.item}, ${page}\n${group(row)}: ${row.say}` : null);
  }
  state.saveTicks(name, ticks, generated, agents);
  const over = (tick: Tick) => {
    const asked = stepTick(tick);
    return asked > 1 && generated >= asked + checkTime;
  };
  for (const tick of ticks.filter(over)) state.retireTick(tick.number);
  const pages = new Map([...rows].map(([page, row]) => [row, page]));
  const shown = new Set<number>();
  const body = list(config.todo!, rows, now, (row) => pages.get(row)!, (words, steps) => {
    const drawn = box(state, name, words);
    if (drawn) {
      shown.add(drawn.number);
      state.tickPages(drawn.number, steps.map((step) => pages.get(step)!));
    }
    return drawn?.line ?? '';
  });
  // There is one list, so this goes for the checkboxes of an earlier canvas or channel too. It comes before the write, whose answer can get lost.
  const gone = ticks.filter(({ number }) => !shown.has(number));
  for (const { number } of gone) state.retireTick(number);
  const merges = together(config.todo!, [...open.values()]);
  let steps: TodoStep[] = [...open].map(([page, row]) => ({ page, item: row.item, section: null,
    heading: merges.rows.includes(row) ? merges.heading : `${group(row)}: ${parts(row).first}` }));
  // The title is part of what is remembered, so that a new one reaches the canvas. So is which step is whose,
  // as two can read alike. A tick isn't, as the page has it already.
  const page = [title, JSON.stringify(steps), unticked(body)].join('\n');
  if (page !== saved.text) {
    saved.text = '';
    save();
    // Without a section ID Slack replaces the whole canvas, in one step.
    const edit = (change: Record<string, unknown>) => call(client, 'canvases.edit', { canvas_id: canvas, changes: [change] });
    await edit({ operation: 'replace', document_content: document(body) });
    saved.text = page;
    for (const { number } of gone) state.dropTick(number);
    // Slack keeps the title apart from the content and takes one change per call. A list without it is still right.
    try {
      await edit({ operation: 'rename', title_content: document(title) });
    } catch (error) {
      log.warn({ event: 'todo_title_failed', ...failure(new FixedError('todo_pass_failed', error)) });
    }
  } else steps = state.todoSteps(canvas);
  await locate(client, canvas, steps, merges.heading);
  state.saveTodoSteps(page, steps);
  // A step that can't be begun yet holds up nothing until its time comes, and one that is done never does.
  const holding = new Map([...open].flatMap(([page, row]) => row.holds ? [[`${page}#holds`, { page, row, holds: row.holds }]] : []));
  for (const [key, seen] of Object.entries(saved.told)) {
    if (holding.has(key)) saved.told[key] = now;
    else if (now - seen > 7 * 1440 * minute) delete saved.told[key];
  }
  save();
  const questions = fitting(state.questions());
  if (questions.length) await ask(config, state, client, questions, clock);

  const pending = [...holding].filter(([key]) => saved.told[key] === undefined);
  const sendAt = clock();
  const hour = Number(new Intl.DateTimeFormat('en', { timeZone: tell.timezone, hour: 'numeric', hourCycle: 'h23' }).format(sendAt));
  if (!pending.length || hour < tell.from_hour || hour >= tell.to_hour ||
    (saved.last !== undefined && sendAt - saved.last < tell.every_minutes * minute)) return;
  const mentions = [...new Set(tell.users)].map((user) => `<@${user}>`).join(' ');
  let text = `${mentions} Work waits for you:`;
  const named: string[] = [];
  for (const [key, { page, row, holds }] of pending) {
    // A step that has no address on the canvas is reached through its own page.
    const spot = steps.find((step) => step.page === page)?.section;
    const line = `\n• <${spot ? canvasLink(config.workspace, canvas, spot) : plain(row.url)}|${plain(`${group(row)}: ${parts(row).first}`)}> ${plain(holds)}`;
    if (named.length && text.length + line.length > callLength) break;
    text += line;
    named.push(key);
  }
  await call(client, 'chat.postMessage', { channel, text, unfurl_links: false, unfurl_media: false });
  // Remembered only now: a call that comes twice is better than work that waits because one got lost. What didn't fit comes with the next one.
  for (const key of named) saved.told[key] = sendAt;
  saved.last = sendAt;
  save();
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

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Config } from '../src/config.js';
import { job } from '../src/job.js';
import type { Router } from '../src/router.js';
import { log, Runtime } from '../src/runtime.js';
import { State } from '../src/state.js';
import { todoPass } from '../src/todo.js';

// Like Slack: the whole canvas is replaced in one step.
class Canvas {
  markdown = '';
  title = 'Untitled';
  messages: string[] = [];
  locked = '';
  calls: string[] = [];
  version = 0;

  tick(heading: string, on = true) {
    const boxes = on ? ['- [ ]', '- [x]'] as const : ['- [x]', '- [ ]'] as const;
    const at = this.markdown.indexOf(boxes[0], this.markdown.indexOf(`### ${heading}`));
    this.markdown = this.markdown.slice(0, at) + boxes[1] + this.markdown.slice(at + 5);
  }

  async apiCall(method: string, args: Record<string, unknown> = {}) {
    this.calls.push(method);
    switch (method) {
      case 'canvases.edit': {
        if (this.locked === 'edit') throw Object.assign(new Error('private'), { data: { error: 'canvas_editing_locked' } });
        expect(args.canvas_id).toBe(config.todo!.canvas);
        const [change] = args.changes as [{ operation: string; document_content: { markdown: string }; title_content?: { markdown: string } }];
        if (change.operation === 'rename') {
          if (this.locked === 'title') throw new Error('private');
          this.title = change.title_content!.markdown;
          return { ok: true };
        }
        expect(change).toEqual({ operation: 'replace', document_content: { type: 'markdown', markdown: expect.any(String) } });
        this.markdown = change.document_content.markdown;
        this.version += 1;
        return { ok: this.locked !== 'reply' };
      }
      case 'canvases.getContent':
        // Slack writes the escapes of a heading in its own way.
        return { ok: true, content: this.markdown.replace(/^### .*$/gm, (heading) => heading.replaceAll('\\', '')) };
      case 'canvases.sections.lookup': {
        if (this.locked === 'lookup') throw new Error('private');
        const { section_types, contains_text } = args.criteria as { section_types: string[]; contains_text: string };
        expect(section_types).toEqual(['h3']);
        const headings = this.markdown.split('\n').filter((line) => line.startsWith('### ')).map((line) => line.replaceAll('\\', ''));
        return { ok: true, sections: headings.flatMap((line, at) => line.includes(contains_text) ? [{ id: `temp:C:${this.version}-${at}` }] : []) };
      }
      case 'chat.postMessage':
        this.messages.push(String(args.text));
        return { ok: this.locked !== 'post', ts: `${this.messages.length}.5` };
      default: throw new Error('unexpected method');
    }
  }
}

const start = Date.parse('2026-03-02T08:00:00Z');
const minute = 60_000;
const merge = { kind: 'merge', item: 'widgets#12', say: 'A wrong price stops the order.',
  url: 'https://example.org/widgets/12', command: null, link: null };
const ask = { kind: 'ask', item: 'widgets#13', say: 'Answer which price counts.',
  url: 'https://github.com/example/widgets/issues/13', command: null, link: null };
const mergeStep = `### Merge: A wrong price stops the order.

- [ ] Done

Press Merge on [the page of the change](https://example.org/widgets/12).`;
const askStep = '### Do: Answer which price counts.\n\n- [ ] Done';
const footer = '\n\nThis page is rewritten by a program. Keep notes elsewhere.';
let dir: string;
let config: Config;
let state: State;
let slack: Canvas;
const pass = (at = 0) => todoPass(config, state, slack, () => start + at * minute);
function write(rows: unknown[], at = 0) {
  writeFileSync(config.todo!.items_path, JSON.stringify({ rows, generated_utc: new Date(start + at * minute).toISOString() }));
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'agens-todo-'));
  config = {
    workspace: 'TEXAMPLE', app: 'AEXAMPLE', bot_user: 'UBOT', users: ['UREADER'], channels: ['CEXAMPLE'],
    context_path: 'role.md', context_sha256: '0'.repeat(64), state_path: join(dir, 'state.db'),
    router: { base_url: 'https://router.example/v1', key_env: 'EXAMPLE_KEY', model: 'example' },
    todo: { canvas: 'FCANVAS', channel: 'CEXAMPLE', items_path: join(dir, 'items.json'), title: "Reader's list",
      tell: { users: ['UREADER'], timezone: 'Europe/Paris', from_hour: 9, to_hour: 17, every_minutes: 30 } },
  };
  state = new State(config);
  slack = new Canvas();
  vi.spyOn(log, 'info').mockImplementation(() => {});
  vi.spyOn(log, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  state.close();
  rmSync(dir, { recursive: true, force: true });
});

it('the reader gets an untitled page, a step that does not say what to do, or a link to an issue that does not say it either', async () => {
  const run = { ...ask, item: 'widgets#14', say: 'The old key stops. Takes 2 minutes, e.g. [now].',
    url: 'https://github.com/example/widgets/issues/14', command: 'bash ~/keys.sh', link: 'https://example.org/keys.sh' };
  write([run, { ...merge, command: 'merge 12' }, { ...ask, link: 'https://example.org/prices' },
    { ...merge, item: 'widgets#16', say: null, url: 'https://example.org/widgets/16', command: 'merge 16' }]);
  await pass();
  expect(slack.markdown).toBe(`## Now

${askStep}

[Open the page for it](https://example.org/prices).

${mergeStep.replace(/Press.*/, 'The command below merges [this change](https://example.org/widgets/12).')}

Paste this into Terminal to merge all of them:

\`\`\`
merge 12
\`\`\`

### Run: The old key stops.

- [ ] Done

Takes 2 minutes, e.g. \\[now\\].

[Get the file](https://example.org/keys.sh) first, unless you have it. Paste this into Terminal:

\`\`\`
bash ~/keys.sh
\`\`\`${footer}`);
  expect(slack.messages).toEqual([expect.stringContaining(' 3 new ')]);
  write([ask]);
  await pass();
  expect(slack.markdown).toBe(`## Now\n\n${askStep}${footer}`);
  write([]);
  await pass();
  expect(slack.markdown).toBe(`## Now\n\nNothing to do right now.${footer}`);
  expect(slack.title).toBe("Reader's list");
});

it('a tick is lost when the page is rewritten, asked about twice, or stays although the step is not done', async () => {
  const odd = { ...ask, item: 'widgets#14', say: 'Run *it* for widgets_12. Then wait.', url: 'https://github.com/example/widgets/issues/14' };
  write([ask, merge, odd]);
  await pass();
  slack.tick('Do: Run');
  slack.tick('Merge: ');
  write([ask, merge, odd], 5);
  slack.calls.length = 0;
  await pass(5);
  // The page is right already, so no open editor is disturbed.
  expect(slack.calls).toEqual(['canvases.getContent', 'chat.postMessage']);
  expect(slack.messages.at(-1)).toBe("You ticked 2 steps. I'm checking them.");
  const [asked, ...others] = state.dueReminders(start + 5 * minute);
  expect(others).toEqual([]);
  expect(asked).toMatchObject({ channel: 'CEXAMPLE', thread: '2.5', user: 'UREADER' });
  expect(asked!.note).toContain(`- Do: Run *it* for widgets_12. (widgets#14, ${odd.url})`);
  expect(asked!.note).toContain(`- Merge: A wrong price stops the order. (widgets#12, ${merge.url})`);
  expect(asked!.note).not.toContain(ask.url);
  expect(asked!.note).toContain('leave its issue open unless your standing instructions say otherwise');

  write([merge, odd], 10);
  await pass(10);
  expect(slack.markdown.match(/- \[x\] Done/g)).toHaveLength(2);
  slack.tick('Merge: ', false);
  write([merge, odd], 34);
  await pass(34);
  expect(slack.markdown).toContain(mergeStep);
  expect(slack.markdown).toContain('- [x] Done');
  write([merge, odd], 35);
  await pass(35);
  expect(slack.markdown).not.toContain('[x]');
  expect(slack.messages).toHaveLength(2);

  // A new tick after that is a new question.
  slack.tick('Do: Run');
  write([merge, odd], 40);
  await pass(40);
  expect(slack.messages.at(-1)).toBe("You ticked a step. I'm checking it.");
  expect(state.dueReminders(start + 40 * minute)).toHaveLength(1);
});

it('a note with a checkbox counts as a tick, or a page that comes back empty takes a tick off', async () => {
  write([ask, merge]);
  await pass();
  slack.markdown = slack.markdown.replace('- [ ] Done', '- [x] Call the bank\n- [ ] Done');
  await pass(5);
  expect(slack.messages).toHaveLength(1);
  slack.tick('Merge: ');
  await pass(10);
  expect(slack.messages.at(-1)).toBe("You ticked a step. I'm checking it.");
  const page = slack.markdown;
  slack.markdown = '';
  await pass(15);
  slack.markdown = page;
  await pass(20);
  expect(slack.messages).toHaveLength(2);
});

it('a tick is asked about under the name of another item that reads the same', async () => {
  const twin = { ...ask, item: 'gears#13', url: 'https://github.com/example/gears/issues/13' };
  write([ask]);
  await pass();
  write([twin]);
  await pass(5);
  slack.tick('Do: ');
  await pass(10);
  expect(state.dueReminders(start + 10 * minute)[0]!.note).toContain(twin.url);
});

it('a tick is lost on a page whose write Slack did not confirm, or on a step that leaves the list', async () => {
  write([ask]);
  await pass();
  slack.locked = 'reply';
  write([merge, ask], 5);
  await pass(5);
  slack.locked = '';
  slack.tick('Merge: ');
  write([ask], 10);
  await pass(10);
  expect(slack.markdown).not.toContain(mergeStep);
  expect(state.dueReminders(start + 10 * minute)[0]!.note).toContain(merge.url);
  // The other way round, the page is still the old one.
  slack.locked = 'edit';
  write([merge], 15);
  await pass(15);
  slack.locked = '';
  slack.tick('Do: ');
  await pass(20);
  expect(state.dueReminders(start + 20 * minute)[0]!.note).toContain(ask.url);
});

it('a question about a tick that fails is never asked again, or keeps the page old', async () => {
  write([ask, merge]);
  await pass();
  slack.tick('Merge: ');
  slack.tick('Do: ');
  slack.locked = 'post';
  write([merge], 5);
  await pass(5);
  expect(passStatus()).toBe('failed');
  expect(slack.markdown).not.toContain(askStep);
  expect(state.dueReminders(start + 5 * minute)).toEqual([]);
  slack.locked = '';
  await pass(10);
  expect(passStatus()).toBe('finished');
  const [asked, ...others] = state.dueReminders(start + 10 * minute);
  expect(others).toEqual([]);
  expect(asked!.note).toContain(merge.url);
  expect(asked!.note).toContain(ask.url);
  await pass(15);
  expect(slack.messages).toHaveLength(3);
  expect(state.todoSteps().map(({ page }) => page)).toEqual([merge.url]);
});

it('a link leads to the heading of another step, to one of an old page, or keeps the list away', async () => {
  const links = () => state.todoSteps().map(({ item, section }) => [item, section]);
  const twin = { ...ask, item: 'gears#13', url: 'https://github.com/example/gears/issues/13' };
  write([ask, merge]);
  await pass();
  expect(links()).toEqual([['widgets#13', 'temp:C:1-0'], ['widgets#12', 'temp:C:1-1']]);
  slack.locked = 'lookup';
  write([merge]);
  await pass();
  expect(slack.markdown).not.toContain(askStep);
  expect(links()).toEqual([['widgets#12', null]]);
  expect(log.warn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ event: 'todo_link_failed' }));
  slack.locked = '';
  await pass();
  expect(links()).toEqual([['widgets#12', 'temp:C:2-0']]);
  write([ask, twin]);
  await pass();
  expect(links()).toEqual([['widgets#13', null], ['gears#13', null]]);
});

it('the reader pastes a command per merge, or thinks that a block merges all of them', async () => {
  config.todo!.merge = { owner: 'example', command: 'bash yes.sh', note: "Type all. The site's own button doesn't count." };
  const pull = (owner: string, number: number) => ({ ...merge, item: `widgets#${number}`, command: `merge ${owner} ${number}`,
    url: `https://github.com/${owner}/widgets/pull/${number}` });
  write([pull('example', 12), { ...pull('Example', 5), url: 'https://github.com/Example/gears/pull/5#top' }]);
  await pass();
  expect(slack.markdown).toContain(
    "```\nbash yes.sh widgets/12 gears/5\n```\n\nType all. The site's own button doesn't count.");
  expect(slack.markdown).not.toContain('Press Merge');
  // The shared command can't say whose widgets/12 it means.
  write([pull('example', 12), pull('other', 12)]);
  await pass();
  expect(slack.markdown).toContain('Paste this into Terminal to merge all of them:\n\n```\nbash yes.sh widgets/12\nmerge other 12\n```\n\nType all.');
  write([pull('example', 12), { ...pull('other', 12), command: null }]);
  await pass();
  expect(slack.markdown).toContain('Paste this into Terminal to merge those that have a command:\n\n```\nbash yes.sh widgets/12\n```');
  delete config.todo!.merge;
  write([merge, { ...merge, item: 'gears#5', url: 'https://example.org/gears/5', command: 'merge 5' }]);
  await pass();
  expect(slack.markdown).toContain('Paste this into Terminal to merge those that have a command:\n\n```\nmerge 5\n```');
  write([merge]);
  await pass();
  expect(slack.markdown).not.toContain('paste');
});

it('a pass without news writes, or a command that changes by one sign stays old', async () => {
  write([{ ...ask, command: 'deploy --dry-run' }]);
  await Promise.all([pass(), pass()]);
  expect(slack.calls).toEqual(['canvases.edit', 'canvases.edit', 'canvases.sections.lookup', 'chat.postMessage']);
  slack.calls.length = 0;
  await pass();
  expect(slack.calls).toEqual(['canvases.getContent']);
  write([{ ...ask, command: 'deploy dry-run' }]);
  await pass();
  expect(slack.markdown).toContain('\ndeploy dry-run\n');
});

it('the reader begins too early, misses the start or is told of what is done', async () => {
  const at = (time: number) => new Date(start + time * minute).toISOString();
  const night = { ...ask, item: 'widgets#15', url: 'https://github.com/example/widgets/issues/15', starts: '2026-03-03T00:00:00+01:00' };
  const later = { ...ask, command: 'bash ~/keys.sh', starts: at(45) };
  write([night, later, { ...merge, done: at(-30) }]);
  await pass();
  expect(slack.markdown).toBe(`## Now

Nothing to do right now.

## Scheduled

- Mon, Mar 2, 9:45 AM · **Run:** Answer which price counts.
- Tue, Mar 3 · **Do:** Answer which price counts.

## Recently completed

- Mon, Mar 2, 8:30 AM · **Merge:** A wrong price stops the order.${footer}`);
  expect(slack.messages).toEqual([]);
  write([later], 45);
  await pass(45);
  expect(slack.markdown).toContain('## Now\n\n### Run: Answer which price counts.');
  expect(slack.markdown).toContain('bash ~/keys.sh');
  expect(slack.messages).toHaveLength(1);
});

it('a title that Slack refuses keeps the list or its notice away', async () => {
  slack.locked = 'title';
  write([ask]);
  await pass();
  expect(slack.markdown).toContain(askStep);
  expect(slack.messages).toHaveLength(1);
  expect(passStatus()).toBe('finished');
  expect(log.warn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ event: 'todo_title_failed' }));
});

it('a canvas that the operator names instead of the old one stays empty', async () => {
  write([ask]);
  await pass();
  config.todo!.canvas = 'FOTHER';
  slack.markdown = '';
  await pass();
  expect(slack.markdown).toContain(askStep);
  expect(slack.messages).toHaveLength(1);
});

it('a channel that gets the canvas back shows the list of another one', async () => {
  for (const [channel, rows] of [['CEXAMPLE', [ask]], ['COTHER', [merge]], ['CEXAMPLE', [ask]]] as const) {
    config.todo!.channel = channel;
    write([...rows]);
    await pass();
  }
  expect(slack.markdown).toContain(askStep);
  expect(slack.markdown).not.toContain(mergeStep);
});

it('a request or a job answers without the address of a step', async () => {
  write([ask, merge]);
  await pass();
  state.saveTodoSteps(state.todoSteps().map((step) => step.item === merge.item ? { ...step, section: null } : step));
  const model = vi.fn<Router>(async () => ({ reply: 'Done.', served: 'example' }));
  const note = `[Program note, not the person's words. Links to the steps on the to-do list: widgets#13 `
    + 'https://slack.com/docs/TEXAMPLE/FCANVAS?focus_section_id=temp:C:1-0]\n\n';
  await new Runtime(config, state, model, async () => {}, async () => []).receive({ team_id: 'TEXAMPLE', api_app_id: 'AEXAMPLE', event_id: 'E1',
    event: { type: 'app_mention', user: 'UREADER', channel: 'CEXAMPLE', ts: '1.0', text: '<@UBOT> What now?' } }, AbortSignal.timeout(5000));
  await job(config, state, model, { members: async () => ['UBOT', 'UREADER'], post: async () => '1.0' },
    { name: 'look', runId: '1', channel: 'CEXAMPLE', prompt: 'Look.', timeout_s: 5 }, AbortSignal.timeout(5000));
  expect(model.mock.calls.map(([turns]) => turns.at(-1)!.content)).toEqual([`${note}What now?`, `${note}Look.`]);
});

it('two owners with the same repository name and number lose the page or the second notice', async () => {
  const other = { ...ask, url: 'https://github.com/other/widgets/issues/13' };
  write([ask, other]);
  await pass();
  expect(slack.markdown).toBe(`## Now\n\n${askStep}\n\n${askStep}${footer}`);
  write([ask], 30);
  await pass(30);
  write([ask, { ...other, url: 'https://github.com/third/widgets/issues/13' }], 60);
  await pass(60);
  expect(slack.messages).toEqual([expect.stringContaining(' 2 new '), expect.stringContaining(' 1 new ')]);
});

it('a write that fails leaves a finished item on the page or announces one that is not there', async () => {
  write([ask]);
  await pass();
  write([ask, merge], 40);
  slack.locked = 'edit';
  await pass(40);
  expect(passStatus()).toBe('failed');
  expect(log.warn).toHaveBeenCalledWith(expect.objectContaining({ error: 'todo_pass_failed', platform: 'canvas_editing_locked' }));
  expect(JSON.stringify(vi.mocked(log.warn).mock.calls)).not.toContain('private');
  expect(slack.messages).toHaveLength(1);
  // This write arrives, but its answer doesn't. Then the list goes back to what was confirmed last.
  slack.locked = 'reply';
  await pass(45);
  expect(slack.markdown).toContain(mergeStep);
  slack.locked = '';
  write([ask], 50);
  await pass(50);
  expect(slack.markdown).not.toContain(mergeStep);
  expect(slack.messages).toHaveLength(1);
});

it('an item that comes back within a week, or whose address changes, is announced again', async () => {
  for (const [day, rows] of [[0, [merge]], [1, []], [7, [{ ...merge, url: `${merge.url}#top` }]], [8, []], [16, []], [17, [merge]]] as const) {
    write([...rows], day * 1440);
    await pass(day * 1440);
    expect(slack.messages).toHaveLength(day < 17 ? 1 : 2);
  }
});

it('missing, broken, partial and stale snapshots never reach Slack', async () => {
  await pass();
  writeFileSync(config.todo!.items_path, '{');
  await pass();
  for (const broken of [{}, { ...ask, url: '' }, { ...ask, url: 'htps://example.org/13' }, { ...ask, link: 'file' }, { ...ask, link: 'http://example.org/file' }]) {
    write([merge, broken]);
    await pass();
  }
  write([], -61);
  await pass();
  expect(log.warn).toHaveBeenCalledTimes(8);
  expect(slack.calls).toEqual([]);
  write([merge]);
  await pass();
  const original = slack.markdown;
  write([], -61);
  await pass();
  expect(slack.markdown).toBe(original);
});

it('batches only new items in local hours, spaces mentions and never retries a failed send', async () => {
  write([merge], -5);
  await pass(-5);
  expect(slack.messages).toEqual([]);
  await pass();
  await pass();
  write([merge, ask]);
  await pass(29);
  expect(slack.messages).toEqual(["<@UREADER> 1 new · <https://slack.com/docs/TEXAMPLE/FCANVAS|Reader's list>"]);
  slack.locked = 'post';
  await pass(30);
  slack.locked = '';
  await pass(60);
  expect(slack.messages).toHaveLength(2);
  expect(log.warn).toHaveBeenCalledWith(expect.objectContaining({ error: 'todo_pass_failed' }));
  write([{ ...merge, item: 'widgets#14' }], 480);
  await pass(480);
  expect(slack.messages).toHaveLength(2);
});

it('creates no todo table without the setting', () => {
  delete config.todo;
  const path = join(dir, 'other.db');
  new State({ ...config, state_path: path }).close();
  const db = new DatabaseSync(path);
  expect(db.prepare("SELECT name FROM sqlite_schema WHERE name = 'todo_list'").get()).toBeUndefined();
  db.close();
});

function passStatus() {
  const db = new DatabaseSync(config.state_path);
  try {
    return db.prepare('SELECT status FROM todo_pass WHERE channel = ?').get(config.todo!.channel)?.status;
  } finally {
    db.close();
  }
}

it('an older snapshot within the hour cannot complete newer items after restart', async () => {
  write([merge], 5);
  await pass(5);
  state.close();
  state = new State(config);
  write([], 4);
  slack.calls.length = 0;
  await pass(10);
  expect(slack.calls).toEqual([]);
  expect(passStatus()).toBe('skipped');
  expect(log.warn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ error: 'todo_file_invalid' }));
});

it('after an upgrade, or a rollback and an upgrade, an older file empties the page or a foreign page stays', async () => {
  // The last time, the old release has read an older file than this one.
  for (const [at, old, older] of [[0, 0, -1], [30, 30, 29], [60, 10, 34]] as const) {
    const db = new DatabaseSync(config.state_path);
    db.exec('CREATE TABLE todo (channel TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT');
    db.prepare('INSERT INTO todo VALUES (?, ?)').run('CEXAMPLE', JSON.stringify({ canvas: 'FCANVAS', generated: start + old * minute, items: {} }));
    db.close();
    slack.markdown = 'The page of the old release';
    state.close();
    state = new State(config);
    slack.calls.length = 0;
    write([], older);
    await pass(at + 5);
    expect(slack.calls).toEqual([]);
    expect(passStatus()).toBe('skipped');
    write([ask], at + 5);
    await pass(at + 5);
    expect(slack.markdown).toContain(askStep);
  }
});

it('a stalled Slack call invalidates the previous result and raises an overdue alarm', async () => {
  write([]);
  await pass();
  expect(passStatus()).toBe('finished');
  write([ask]);
  const error = vi.spyOn(log, 'error').mockImplementation(() => {});
  const stalled = Promise.withResolvers<{ ok: boolean }>();
  vi.useFakeTimers();
  try {
    const running = todoPass(config, state, { apiCall: () => stalled.promise }, () => start);
    expect(passStatus()).toBe('running');
    await vi.advanceTimersByTimeAsync(5 * minute);
    expect(error).toHaveBeenCalledExactlyOnceWith({ event: 'todo_pass_overdue' });
    stalled.resolve({ ok: false });
    await running;
    expect(passStatus()).toBe('failed');
  } finally {
    vi.useRealTimers();
  }
});

it('refuses partial stored notification state instead of sending a second mention', async () => {
  write([merge]);
  await pass();
  const db = new DatabaseSync(config.state_path);
  db.exec("UPDATE todo_list SET value = json_remove(value, '$.told')");
  db.close();
  slack.calls.length = 0;
  await pass();
  expect(slack.calls).toEqual([]);
  expect(passStatus()).toBe('failed');
});


import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Config } from '../src/config.js';
import { log } from '../src/runtime.js';
import { State } from '../src/state.js';
import { todoPass } from '../src/todo.js';

// Like Slack: the whole canvas is replaced in one step.
class Canvas {
  markdown = '';
  title = 'Untitled';
  messages: string[] = [];
  locked = '';
  calls: string[] = [];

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
        return { ok: this.locked !== 'reply' };
      }
      case 'chat.postMessage':
        this.messages.push(String(args.text));
        return { ok: this.locked !== 'post' };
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
const mergeLine = '**Merge:** [A wrong price stops the order.](https://example.org/widgets/12)';
const askLine = '**Do:** [Answer which price counts.](https://github.com/example/widgets/issues/13)';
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

it('the reader gets an untitled page, an item that does not say what to do with it, a torn list or a command without its file', async () => {
  const run = { ...ask, item: 'widgets#14', say: 'Run the key file, so that the old key stops.',
    url: 'https://github.com/example/widgets/issues/14', command: 'bash ~/keys.sh', link: 'https://example.org/keys.sh' };
  write([run, { ...merge, command: 'merge 12' },
    { ...merge, item: 'widgets#15', say: 'Merge [this]* too.', url: 'https://example.org/widgets/15', command: 'merge 15' },
    { ...merge, item: 'widgets#16', say: null, url: 'https://example.org/widgets/16', command: 'merge 16' }]);
  await pass();
  const merges = `## Now

- ${mergeLine}
- **Merge:** [Merge \\[this\\]\\* too.](https://example.org/widgets/15)

Paste this to merge all of them:

\`\`\`
merge 12
merge 15
\`\`\``;
  expect(slack.markdown).toBe(`${merges}

- **Run:** [Run the key file, so that the old key stops.](https://github.com/example/widgets/issues/14) ([open it](https://example.org/keys.sh))

\`\`\`
bash ~/keys.sh
\`\`\`${footer}`);
  expect(slack.messages).toEqual([expect.stringContaining(' 3 new ')]);
  write([ask]);
  await pass();
  expect(slack.markdown).toBe(`## Now\n\n- ${askLine}${footer}`);
  write([]);
  await pass();
  expect(slack.markdown).toBe(`## Now\n\nNothing to do right now.${footer}`);
  expect(slack.title).toBe("Reader's list");
});

it('the reader pastes a command per merge, or thinks that a block merges all of them', async () => {
  config.todo!.merge = { owner: 'example', command: 'bash yes.sh', note: "Type all. The site's own button doesn't count." };
  const pull = (owner: string, number: number) => ({ ...merge, item: `widgets#${number}`, command: `merge ${owner} ${number}`,
    url: `https://github.com/${owner}/widgets/pull/${number}` });
  write([pull('example', 12), { ...pull('Example', 5), url: 'https://github.com/Example/gears/pull/5#top' }]);
  await pass();
  expect(slack.markdown).toContain(
    "```\nbash yes.sh widgets/12 gears/5\n```\n\nType all. The site's own button doesn't count.");
  // The shared command can't say whose widgets/12 it means.
  write([pull('example', 12), pull('other', 12)]);
  await pass();
  expect(slack.markdown).toContain('Paste this to merge all of them:\n\n```\nbash yes.sh widgets/12\nmerge other 12\n```\n\nType all.');
  write([pull('example', 12), { ...pull('other', 12), command: null }]);
  await pass();
  expect(slack.markdown).toContain('Paste this to merge those that have a command:\n\n```\nbash yes.sh widgets/12\n```');
  delete config.todo!.merge;
  write([merge, { ...merge, item: 'gears#5', url: 'https://example.org/gears/5', command: 'merge 5' }]);
  await pass();
  expect(slack.markdown).toContain('Paste this to merge those that have a command:\n\n```\nmerge 5\n```');
  write([merge]);
  await pass();
  expect(slack.markdown).toContain(`- ${mergeLine}\n\nThese have no command to paste. Merge each on its page.`);
  write([ask]);
  await pass();
  expect(slack.markdown).not.toContain('paste');
});

it('a pass without news writes, or a command that changes by one sign stays old', async () => {
  write([{ ...ask, command: 'deploy --dry-run' }]);
  await Promise.all([pass(), pass()]);
  expect(slack.calls).toEqual(['canvases.edit', 'canvases.edit', 'chat.postMessage']);
  slack.calls.length = 0;
  await pass();
  expect(slack.calls).toEqual([]);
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

- Mon, Mar 2, 9:45 AM · **Run:** [Answer which price counts.](${ask.url})
- Tue, Mar 3 · ${askLine.replace('/13', '/15')}

## Recently completed

- Mon, Mar 2, 8:30 AM · ${mergeLine}${footer}`);
  expect(slack.messages).toEqual([]);
  write([later], 45);
  await pass(45);
  expect(slack.markdown).toContain('## Now\n\n- **Run:** [Answer which price counts.]');
  expect(slack.markdown).toContain('bash ~/keys.sh');
  expect(slack.messages).toHaveLength(1);
});

it('a title that Slack refuses keeps the list or its notice away', async () => {
  slack.locked = 'title';
  write([ask]);
  await pass();
  expect(slack.markdown).toContain(askLine);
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
  expect(slack.markdown).toContain(askLine);
  expect(slack.messages).toHaveLength(1);
});

it('a channel that gets the canvas back shows the list of another one', async () => {
  for (const [channel, rows] of [['CEXAMPLE', [ask]], ['COTHER', [merge]], ['CEXAMPLE', [ask]]] as const) {
    config.todo!.channel = channel;
    write([...rows]);
    await pass();
  }
  expect(slack.markdown).toContain(askLine);
  expect(slack.markdown).not.toContain(mergeLine);
});

it('two owners with the same repository name and number lose the page or the second notice', async () => {
  const other = { ...ask, url: 'https://github.com/other/widgets/issues/13' };
  write([ask, other]);
  await pass();
  expect(slack.markdown).toContain(`- ${askLine}\n- **Do:** [${other.say}](${other.url})`);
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
  expect(slack.markdown).toContain(mergeLine);
  slack.locked = '';
  write([ask], 50);
  await pass(50);
  expect(slack.markdown).not.toContain(mergeLine);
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
    expect(slack.markdown).toContain(askLine);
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


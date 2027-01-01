import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Config } from '../src/config.js';
import { Proposals } from '../src/proposal.js';
import { log } from '../src/runtime.js';
import { State } from '../src/state.js';
import { todoPass } from '../src/todo.js';

// Like Slack: the whole canvas is replaced in one step, and read back as markdown.
class Canvas {
  markdown = '';
  messages: string[] = [];
  locked = '';
  calls: string[] = [];

  tick(words: string, checked = true) {
    const before = this.markdown;
    this.markdown = before.split('\n').map((line) =>
      line.includes(words) ? line.replace(/^- \[[ x]\]/, checked ? '- [x]' : '- [ ]') : line).join('\n');
    expect(this.markdown).not.toBe(before);
  }

  async apiCall(method: string, args: Record<string, unknown> = {}) {
    this.calls.push(method);
    switch (method) {
      case 'conversations.info':
        return { ok: true, channel: this.markdown ? { properties: { canvas: { file_id: 'FCANVAS' } } } : {} };
      case 'conversations.canvases.create':
        this.markdown = (args.document_content as { markdown: string }).markdown;
        return { ok: true, canvas_id: 'FCANVAS' };
      case 'canvases.getContent':
        return { ok: true, content: this.markdown };
      case 'canvases.edit': {
        if (this.locked === 'edit') throw Object.assign(new Error('private'), { data: { error: 'canvas_editing_locked' } });
        const [change] = args.changes as [{ document_content: { markdown: string } }];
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
const mergeLine = '[A wrong price stops the order.](https://example.org/widgets/12)';
const askLine = '[Answer which price counts.](https://github.com/example/widgets/issues/13)';
const footer = '\n\nThis page is rewritten by a program. Keep notes elsewhere.';
let dir: string;
let config: Config;
let state: State;
let proposals: Proposals;
let slack: Canvas;
const pass = (at = 0) => todoPass(config, state, slack, proposals, () => start + at * minute);
function write(rows: unknown[], at = 0) {
  writeFileSync(config.todo!.items_path, JSON.stringify({ rows, generated_utc: new Date(start + at * minute).toISOString() }));
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'agens-todo-'));
  config = {
    workspace: 'TEXAMPLE', app: 'AEXAMPLE', bot_user: 'UBOT', users: ['UREADER'], channels: ['CEXAMPLE'],
    context_path: 'role.md', context_sha256: '0'.repeat(64), state_path: join(dir, 'state.db'),
    router: { base_url: 'https://router.example/v1', key_env: 'EXAMPLE_KEY', model: 'example' },
    todo: { channel: 'CEXAMPLE', items_path: join(dir, 'items.json'), title: "Reader's list",
      tell: { users: ['UREADER'], timezone: 'Europe/Paris', from_hour: 9, to_hour: 17, every_minutes: 30 } },
    approvals: { approvers: ['UREADER'], repos: ['example/widgets'], expire_minutes: 60, outbox_path: dir,
      github_api_url: 'https://api.github.com', unattended: { enabled: true, kinds: ['github_issue_edit'],
        max_per_hour: 10, inboxes: [], tag: 'example', attribution: 'example' } },
  };
  state = new State(config);
  proposals = new Proposals(config.state_path);
  slack = new Canvas();
  vi.spyOn(log, 'info').mockImplementation(() => {});
  vi.spyOn(log, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  proposals.close();
  state.close();
  rmSync(dir, { recursive: true, force: true });
});

it('the reader gets a raw title, an empty group, a torn list or a command without its file', async () => {
  const run = { ...ask, item: 'widgets#14', say: 'Run the key file, so that the old key stops.',
    url: 'https://github.com/example/widgets/issues/14', command: 'bash ~/keys.sh', link: 'https://example.org/keys.sh' };
  write([run, { ...merge, command: 'merge 12' },
    { ...merge, item: 'widgets#15', say: 'Merge [this]* too.', url: 'https://example.org/widgets/15', command: 'merge 15' },
    { ...merge, item: 'widgets#16', say: null, url: 'https://example.org/widgets/16', command: 'merge 16' },
    { ...merge, item: 'widgets#17', url: 'http://example.org/17', command: 'merge 17' }]);
  await pass();
  const merges = `# Reader's list

## Merge

- [ ] ${mergeLine}
- [ ] [Merge \\[this\\]\\* too.](https://example.org/widgets/15)

### Paste this to merge all of them

\`\`\`
merge 12
merge 15
\`\`\``;
  expect(slack.markdown).toBe(`${merges}

## Run

- [ ] [Run the key file, so that the old key stops.](https://github.com/example/widgets/issues/14) ([open it](https://example.org/keys.sh))

\`\`\`
bash ~/keys.sh
\`\`\`${footer}`);
  expect(slack.messages).toEqual([expect.stringContaining(' 3 new ')]);
  write([ask]);
  await pass();
  expect(slack.markdown).toBe(`# Reader's list\n\n## Approve\n\n- [ ] ${askLine}${footer}`);
  write([]);
  await pass();
  expect(slack.markdown).toBe(`# Reader's list\n\n## Nothing to do right now${footer}`);
});

it('the list of an older release stays, its boxes close an ask, or its items are announced again', async () => {
  const db = new DatabaseSync(config.state_path);
  db.prepare('INSERT INTO todo VALUES (?, ?)').run('CEXAMPLE', JSON.stringify({ canvas: 'FCANVAS', generated: start - minute,
    items: { 'widgets#13': { told: true, askTick: null, moving: { id: 'old', fromDone: true } } } }));
  db.close();
  slack.markdown = `## To do\n- [ ] [Review](${merge.url}) (widgets#12)\n## Done this week\n- [x] [Old](${ask.url}) (widgets#13) 2026-03-01`;
  write([ask]);
  slack.locked = 'edit';
  await pass();
  slack.locked = '';
  await pass();
  await pass();
  expect(slack.markdown).toBe(`# Reader's list\n\n## Approve\n\n- [ ] ${askLine}${footer}`);
  expect(proposals.uncarded(start)).toEqual([]);
  expect(slack.messages).toEqual([]);
});

it('a canvas that somebody else filled is overwritten', async () => {
  slack.markdown = 'The plan of the whole team';
  write([ask]);
  await pass();
  expect(slack.markdown).toBe('The plan of the whole team');
  expect(passStatus()).toBe('failed');
  expect(log.warn).toHaveBeenCalledWith(expect.objectContaining({ error: 'todo_canvas_in_use' }));
});

it('a copied box closes an ask against its twin, or a repeated tick closes it twice', async () => {
  write([ask]);
  await pass();
  slack.markdown += `\n- [x] ${askLine}\n- [ ] ${askLine}`;
  await pass();
  expect(proposals.uncarded(start)).toEqual([]);
  slack.tick(ask.url);
  await pass();
  slack.markdown += `\n- [ ] ${askLine}`;
  await pass();
  await pass();
  expect(slack.markdown).toBe(`# Reader's list\n\n## Approve\n\n- [x] ${askLine}${footer}`);
  expect(proposals.uncarded(start)).toHaveLength(1);
});

it('a command or an address that changes by one sign stays old on the canvas, or its twin gets the tick', async () => {
  const twin = { ...ask, url: 'https://github.com/exam-ple/widgets/issues/13' };
  write([{ ...ask, command: 'deploy --dry-run' }]);
  await pass();
  write([{ ...ask, command: 'deploy dry-run' }]);
  await pass();
  expect(slack.markdown).toContain('\ndeploy dry-run\n');
  slack.tick(ask.url);
  config.approvals!.repos.push('exam-ple/widgets');
  write([twin]);
  await pass();
  expect(slack.markdown).toContain(`- [ ] [Answer which price counts.](${twin.url})`);
  expect(proposals.uncarded(start)).toEqual([]);
});

it('a write that fails leaves an old line, closes an ask twice or never reopens a merge', async () => {
  write([merge, ask]);
  await pass();
  slack.tick(ask.url);
  slack.tick(merge.url);
  await pass();
  write([{ ...merge, say: 'Another sentence.' }], 11);
  slack.locked = 'reply';
  await pass(11);
  expect(slack.markdown).toContain('- [ ] [Another sentence.]');
  // The second failure doesn't reach the canvas.
  write([merge, ask], 12);
  slack.locked = 'edit';
  slack.tick(merge.url);
  await pass(12);
  slack.locked = '';
  await pass(13);
  expect(slack.markdown).toBe(`# Reader's list\n\n## Approve\n\n- [ ] ${askLine}\n\n## Merge\n\n- [ ] ${mergeLine}, still open${footer}`);
  expect(proposals.uncarded(start)).toHaveLength(1);
});

it('an ask that comes back before its ticked box could go is closed without a new tick', async () => {
  write([ask]);
  await pass();
  slack.tick(ask.url);
  await pass();
  slack.locked = 'edit';
  write([]);
  await pass();
  write([ask]);
  await pass();
  slack.locked = '';
  await pass();
  expect(proposals.uncarded(start)).toHaveLength(1);
});

it('the reader pastes a command per merge, or the note under it piles up', async () => {
  config.todo!.merge = { command: 'bash yes.sh', note: "Type all. The site's own button doesn't count." };
  write([merge, { ...merge, item: 'gears#5', url: 'https://example.org/gears/5', command: 'merge 5' }]);
  await pass();
  const block = "```\nbash yes.sh widgets/12 gears/5\n```\n\nType all. The site's own button doesn't count.";
  expect(slack.markdown).toContain(block);
  slack.markdown = slack.markdown.replaceAll("'", '’');
  write([merge]);
  await pass();
  expect(slack.markdown).toBe(`# Reader's list\n\n## Merge\n\n- [ ] ${mergeLine}\n\n### Paste this to merge all of them\n\n${block.replace(' gears/5', '')}${footer}`);
  write([ask]);
  await pass();
  expect(slack.markdown).not.toContain('yes.sh');
});

it('a pass without news overwrites what the reader just wrote, or a deleted item never comes back', async () => {
  write([merge]);
  await Promise.all([pass(), pass()]);
  expect(slack.calls.filter((m) => m === 'canvases.getContent')).toHaveLength(1);
  slack.tick(merge.url);
  slack.calls.length = 0;
  await pass();
  expect(slack.calls).toEqual(['canvases.getContent']);
  write([merge, ask]);
  await pass();
  expect(slack.markdown).toContain(`- [x] ${mergeLine}`);
  slack.markdown = `# Reader's list\n\n- [ ] ${askLine}`;
  await pass();
  expect(slack.markdown).toContain(mergeLine);
});

it('reopens a ticked merge only with a file generated ten minutes after observation', async () => {
  write([merge]);
  await pass();
  slack.tick(merge.url);
  await pass(5);
  write([merge], 14);
  await pass(20);
  expect(slack.markdown).toContain(`- [x] ${mergeLine}`);
  write([merge], 15);
  await pass(21);
  await pass(22);
  expect(slack.markdown).toContain(`- [ ] ${mergeLine}, still open`);
  expect(slack.messages).toHaveLength(1);
});

it('a failed edit loses a tick or announces an item that is not there', async () => {
  write([ask]);
  await pass();
  slack.tick(ask.url);
  write([ask, merge]);
  slack.locked = 'edit';
  await pass(40);
  expect(passStatus()).toBe('failed');
  expect(log.warn).toHaveBeenCalledWith(expect.objectContaining({ error: 'todo_pass_failed', platform: 'canvas_editing_locked' }));
  expect(JSON.stringify(vi.mocked(log.warn).mock.calls)).not.toContain('private');
  expect(slack.messages).toHaveLength(1);
  slack.locked = '';
  await pass(45);
  expect(slack.markdown).toContain(`- [x] ${askLine}`);
  expect(slack.markdown).toContain(`- [ ] ${mergeLine}`);
  expect(slack.messages).toHaveLength(2);
  expect(proposals.uncarded(start)).toHaveLength(1);
});

it('an item that comes back within a week is announced again', async () => {
  for (const [day, rows] of [[0, [merge]], [1, []], [7, [merge]], [8, []], [16, []], [17, [merge]]] as const) {
    write([...rows], day * 1440);
    await pass(day * 1440);
    expect(slack.messages).toHaveLength(day < 17 ? 1 : 2);
  }
});

it('a ticked ask needs both permissions and stores one completed close across passes', async () => {
  write([ask]);
  await pass();
  slack.tick(ask.url);
  config.approvals!.repos = ['example/other'];
  await pass();
  config.approvals!.repos = ['example/widgets'];
  config.approvals!.unattended!.enabled = false;
  await pass();
  expect(log.warn).toHaveBeenCalledTimes(2);
  expect(proposals.uncarded(start)).toHaveLength(0);
  config.approvals!.unattended!.enabled = true;
  await pass();
  await pass();
  const rows = proposals.uncarded(start);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ status: 'approved', decided_by: 'unattended' });
  expect(JSON.parse(rows[0]!.content)).toEqual({ kind: 'github_issue_edit', repo: 'example/widgets',
    number: 13, state: 'closed', reason: 'completed' });
  expect(slack.markdown).toContain(`- [x] ${askLine}`);
});

it('a rejected ask can be ticked again without repeating a continuous tick after restart', async () => {
  config.approvals!.unattended!.max_per_hour = 1;
  write([ask, { ...ask, item: 'widgets#14', url: 'https://github.com/example/widgets/issues/14' }]);
  await pass();
  slack.tick('issues/14');
  await pass();
  slack.tick(ask.url);
  await pass(5);
  const pending = proposals.uncarded(start).find((row) => row.status === 'pending')!;
  expect(proposals.decide(pending.id, 'rejected', 'UREADER', start + 6 * minute)).toBe(true);
  state.close();
  state = new State(config);
  await pass(10);
  expect(proposals.uncarded(start)).toHaveLength(1);
  slack.tick(ask.url, false);
  await pass(15);
  slack.tick(ask.url);
  write([ask], 65);
  await pass(65);
  await pass(70);
  const retry = proposals.uncarded(start + 70 * minute);
  expect(retry).toHaveLength(2);
  expect(retry[1]).toMatchObject({ content: pending.content, status: 'approved', decided_by: 'unattended' });
});

it('a returned ask gets one new proposal when checked again', async () => {
  write([ask]);
  await pass();
  slack.tick(ask.url);
  await pass();
  write([]);
  await pass();
  write([ask]);
  await pass();
  expect(proposals.uncarded(start)).toHaveLength(1);
  slack.tick(ask.url);
  await pass();
  await pass();
  expect(proposals.uncarded(start)).toHaveLength(2);
});

it('missing, broken, partial and stale snapshots never reach Slack', async () => {
  await pass();
  writeFileSync(config.todo!.items_path, '{');
  await pass();
  write([merge, {}]);
  await pass();
  write([], -61);
  await pass();
  expect(log.warn).toHaveBeenCalledTimes(4);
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
  expect(db.prepare("SELECT name FROM sqlite_schema WHERE name = 'todo'").get()).toBeUndefined();
  db.close();
});

it('does not close a different allowed repository after the displayed ask was ticked', async () => {
  write([ask]);
  await pass();
  slack.tick(ask.url);
  config.approvals!.repos.push('other/widgets');
  write([{ ...ask, url: 'https://github.com/other/widgets/issues/13' }], 1);
  await pass(1);
  expect(proposals.uncarded(start)).toEqual([]);
  expect(slack.markdown).toContain('- [ ] [Answer which price counts.](https://github.com/other/widgets/issues/13)');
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

it('a stalled Slack call invalidates the previous result and raises an overdue alarm', async () => {
  write([]);
  await pass();
  expect(passStatus()).toBe('finished');
  const error = vi.spyOn(log, 'error').mockImplementation(() => {});
  const stalled = Promise.withResolvers<{ ok: boolean }>();
  vi.useFakeTimers();
  try {
    const running = todoPass(config, state, { apiCall: () => stalled.promise }, proposals, () => start);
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

it('refuses a missing stored ask tick instead of proposing the same close again', async () => {
  write([ask]);
  await pass();
  slack.tick(ask.url);
  await pass();
  const db = new DatabaseSync(config.state_path);
  try {
    db.prepare("UPDATE todo SET value = json_remove(value, ?)").run(`$.items."${ask.url}".askTick`);
    const stored = () => db.prepare('SELECT value FROM todo').get();
    const damaged = stored();
    slack.calls.length = 0;
    await pass();
    expect(passStatus()).toBe('failed');
    expect(slack.calls).toEqual([]);
    expect(stored()).toEqual(damaged);
    expect(proposals.uncarded(start)).toHaveLength(1);
  } finally {
    db.close();
  }
});

it('refuses partial stored notification state instead of sending a second mention', async () => {
  write([merge]);
  await pass();
  const db = new DatabaseSync(config.state_path);
  db.exec("UPDATE todo SET value = json_remove(value, '$.items')");
  db.close();
  slack.calls.length = 0;
  await pass();
  expect(slack.calls).toEqual([]);
  expect(passStatus()).toBe('failed');
});


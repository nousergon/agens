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

type Change = { operation: string; section_id?: string; document_content?: { markdown: string } };

// IDs survive insertions. Like Slack, lookup matches substrings, including both copies during a move.
class Canvas {
  parts: { id: string; text: string }[] = [];
  messages: string[] = [];
  next = 0;
  beforeEdit?: () => void;
  locked = '';
  missing = '';
  calls: string[] = [];

  get markdown() { return this.parts.map(({ text }) => text).join('\n'); }
  parse(markdown: string) {
    return (markdown.match(/```[^]*?```|[^\n]+/g) ?? []).map((text) => ({ id: String(++this.next), text }));
  }
  tick(item: string, checked = true) {
    const part = this.parts.find((p) => p.text.endsWith(`(${item})`))!;
    part.text = part.text.replace(/^- \[[ x]\]/, checked ? '- [x]' : '- [ ]');
  }

  async apiCall(method: string, args: Record<string, unknown> = {}) {
    this.calls.push(method);
    switch (method) {
      case 'conversations.info':
        return { ok: true, channel: this.parts.length ? { properties: { canvas: { file_id: 'FCANVAS' } } } : {} };
      case 'conversations.canvases.create':
        this.parts = this.parse((args.document_content as { markdown: string }).markdown);
        return { ok: true, canvas_id: 'FCANVAS' };
      case 'canvases.getContent':
        return { ok: true, document_content: { markdown: this.markdown } };
      case 'canvases.sections.lookup': {
        const { contains_text, section_types } = args.criteria as { contains_text: string; section_types?: string[] };
        return { ok: true, sections: this.parts.filter(({ text }) => contains_text !== this.missing &&
          (!section_types || text.startsWith('#')) && text.includes(contains_text)).map(({ id }) => ({ id })) };
      }
      case 'canvases.edit': {
        this.beforeEdit?.();
        const [change] = args.changes as [Change];
        const { operation, section_id, document_content } = change;
        if (operation === this.locked) throw Object.assign(new Error('private'), { data: { error: 'canvas_editing_locked' } });
        const index = this.parts.findIndex((p) => p.id === section_id);
        if (index < 0 && operation !== 'insert_at_start') throw new Error('missing section');
        const parts = document_content ? this.parse(document_content.markdown) : [];
        if (operation === 'insert_at_start') this.parts.unshift(...parts);
        else if (operation === 'insert_after') this.parts.splice(index + 1, 0, ...parts);
        else if (operation === 'delete' || operation === 'replace') this.parts.splice(index, 1, ...parts);
        else throw new Error('unexpected edit');
        return { ok: true };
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
const merge = { kind: 'merge', item: 'widgets#12', title: 'Review', url: 'https://example.org/widgets/12', command: null };
const ask = { kind: 'ask', item: 'widgets#13', title: 'Answer', url: 'https://github.com/example/widgets/issues/13', command: null };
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
    todo: { channel: 'CEXAMPLE', items_path: join(dir, 'items.json'),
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

it('keeps a concurrent tick while adding another row and never overlaps a pass', async () => {
  write([merge]);
  await Promise.all([pass(), pass()]);
  expect(slack.calls.filter((m) => m === 'canvases.getContent')).toHaveLength(1);
  slack.beforeEdit = () => slack.tick(merge.item);
  write([merge, ask]);
  await pass();
  expect(slack.markdown).toContain('- [x] [Review]');
  expect(slack.markdown).toContain('- [ ] [Answer]');
});

it('finishes a cut-short move once across restart and prunes only after seven days', async () => {
  write([merge]);
  await pass();
  write([]);
  slack.locked = 'delete';
  await pass();
  expect(slack.markdown.match(/widgets#12/g)).toHaveLength(2);
  expect(log.warn).toHaveBeenCalledWith(expect.objectContaining({ error: 'todo_pass_failed', platform: 'canvas_editing_locked' }));
  expect(JSON.stringify(vi.mocked(log.warn).mock.calls)).not.toContain('private');
  slack.locked = '';
  state.close();
  state = new State(config);
  await pass();
  expect(slack.markdown).toBe('## To do\n## Done this week\n- [x] [Review](https://example.org/widgets/12) (widgets#12) 2026-03-02');
  expect(slack.calls.filter((m) => m === 'conversations.info')).toHaveLength(1);
  for (const days of [7, 8]) {
    write([], days * 1440);
    await pass(days * 1440);
    expect(slack.markdown.includes(merge.item)).toBe(days === 7);
  }
});

it('reopens a ticked merge only with a file generated ten minutes after observation', async () => {
  write([merge]);
  await pass();
  slack.tick(merge.item);
  await pass(5);
  write([merge], 14);
  await pass(20);
  expect(slack.markdown).toContain('- [x]');
  write([merge], 15);
  await pass(21);
  await pass(22);
  expect(slack.markdown).toContain('- [ ] [Review](https://example.org/widgets/12) (widgets#12), still open');
  expect(slack.messages).toHaveLength(1);
});

it('a ticked ask needs both permissions and stores one completed close across passes', async () => {
  write([ask]);
  await pass();
  slack.tick(ask.item);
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
  expect(slack.markdown).toContain('- [x]');
});

it('a rejected ask can be ticked again without repeating a continuous tick after restart', async () => {
  config.approvals!.unattended!.max_per_hour = 1;
  write([ask, { ...ask, item: 'widgets#14', url: 'https://github.com/example/widgets/issues/14' }]);
  await pass();
  slack.tick('widgets#14');
  await pass();
  slack.tick(ask.item);
  await pass(5);
  const pending = proposals.uncarded(start).find((row) => row.status === 'pending')!;
  expect(proposals.decide(pending.id, 'rejected', 'UREADER', start + 6 * minute)).toBe(true);
  state.close();
  state = new State(config);
  await pass(10);
  expect(proposals.uncarded(start)).toHaveLength(1);
  slack.tick(ask.item, false);
  await pass(15);
  slack.tick(ask.item);
  write([ask], 65);
  await pass(65);
  await pass(70);
  const retry = proposals.uncarded(start + 70 * minute);
  expect(retry).toHaveLength(2);
  expect(retry[1]).toMatchObject({ content: pending.content, status: 'approved', decided_by: 'unattended' });
});

it('remembers an untick even when resuming another item’s move fails', async () => {
  write([merge, ask]);
  await pass();
  slack.tick(ask.item);
  await pass();
  write([ask]);
  slack.locked = 'delete';
  await pass();
  expect(slack.markdown.match(/widgets#12/g)).toHaveLength(2);
  slack.tick(ask.item, false);
  await pass();
  expect(passStatus()).toBe('failed');
  slack.locked = '';
  slack.tick(ask.item);
  await pass();
  await pass();
  expect(proposals.uncarded(start)).toHaveLength(2);
});

it('a returned ask gets one new proposal when checked again', async () => {
  write([ask]);
  await pass();
  slack.tick(ask.item);
  await pass();
  write([]);
  await pass();
  write([ask]);
  await pass();
  expect(proposals.uncarded(start)).toHaveLength(1);
  slack.tick(ask.item);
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

it('adopts a canvas without touching personal lines in ten passes', async () => {
  const personal = '- [ ]  my *own* line (private#9)';
  slack.parts = slack.parse('A note with  two spaces.');
  write([merge]);
  await pass();
  slack.parts.splice(2, 0, ...slack.parse(personal));
  for (let i = 0; i < 10; i++) await pass();
  expect(slack.markdown.split('\n')).toContain(personal);
  expect(slack.markdown).toContain('A note with  two spaces.');
  expect(slack.markdown).toMatch(/^## To do\n- \[ \].*\n.*\n## Done this week/);
  expect(slack.calls).not.toContain('conversations.canvases.create');
});

it('batches only new items in local hours, spaces mentions and never retries a failed send', async () => {
  write([merge], -5);
  await pass(-5);
  expect(slack.messages).toEqual([]);
  await pass();
  await pass();
  write([merge, ask]);
  await pass(29);
  expect(slack.messages).toEqual(['<@UREADER> 1 new · <https://slack.com/docs/TEXAMPLE/FCANVAS|To do>']);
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

it('defers the whole batch if the window closes during editing', async () => {
  write([merge, ask], 479);
  let now = start + 479 * minute;
  slack.beforeEdit = () => { now = start + 480 * minute; };
  await todoPass(config, state, slack, proposals, () => now);
  expect(slack.messages).toEqual([]);
  state.close();
  state = new State(config);
  write([merge, ask], 1440);
  await pass(1440);
  expect(slack.messages).toEqual([expect.stringContaining('<@UREADER> 2 new')]);
});

it('leaves a missing or ambiguous item section alone', async () => {
  write([merge]);
  await pass();
  write([]);
  const before = slack.markdown;
  slack.missing = '(widgets#12)';
  await pass();
  expect(slack.markdown).toBe(before);
  slack.missing = '';
  slack.parts.push(...slack.parse('my note (widgets#12)'));
  await pass();
  expect(slack.markdown).toBe(before + '\nmy note (widgets#12)');
  expect(log.warn).toHaveBeenCalledTimes(2);
});

it('escapes titles, skips insecure URLs and refreshes the single command block', async () => {
  write([{ ...merge, command: 'merge 12', title: '[a]*\n' + 'b'.repeat(220) },
    { ...ask, command: 'merge 13' }, { ...ask, item: 'widgets#14', url: 'http://example.org' }]);
  await pass();
  expect(slack.markdown).toContain('\\[a\\]\\* ' + 'b'.repeat(195) + '](');
  expect(slack.markdown).not.toContain('widgets#14');
  expect(slack.markdown).toContain('## All merges in one command\n```\nmerge 12\nmerge 13\n```\n## Done this week');
  write([{ ...merge, command: 'merge now' }, ask]);
  await pass();
  expect(slack.markdown).toContain('```\nmerge now\n```');
  write([merge, ask]);
  await pass();
  expect(slack.markdown).not.toContain('merge');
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
  slack.tick(ask.item);
  config.approvals!.repos.push('other/widgets');
  write([{ ...ask, url: 'https://github.com/other/widgets/issues/13' }], 1);
  await pass(1);
  expect(proposals.uncarded(start)).toEqual([]);
  expect(slack.markdown).toContain('- [x] [Answer](https://github.com/example/widgets/issues/13)');
  expect(log.warn).toHaveBeenCalledWith({ event: 'todo_close_refused' });
  expect(passStatus()).toBe('partial');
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
  slack.tick(ask.item);
  await pass();
  const db = new DatabaseSync(config.state_path);
  try {
    db.prepare("UPDATE todo SET value = json_remove(value, ?)").run(`$.items."${ask.item}".askTick`);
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

it('a returned row survives an interrupted move back from Done and can finish again', async () => {
  write([merge]);
  await pass();
  write([]);
  await pass();
  write([merge]);
  slack.locked = 'delete';
  await pass();
  expect(slack.markdown.match(/widgets#12/g)).toHaveLength(2);
  slack.locked = '';
  await pass();
  expect(slack.markdown.match(/widgets#12/g)).toHaveLength(1);
  expect(slack.markdown).toContain('## To do\n- [ ] [Review]');
  expect(slack.messages).toHaveLength(1);
  write([]);
  await pass();
  expect(slack.markdown).toContain('## To do\n## Done this week\n- [x] [Review]');
});

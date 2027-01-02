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
    const [from, to] = on ? ['- [ ]', '- [x]'] as const : ['- [x]', '- [ ]'] as const;
    const at = this.markdown.indexOf(from, this.markdown.indexOf(`### ${heading}`));
    this.markdown = this.markdown.slice(0, at) + to + this.markdown.slice(at + 5);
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
        return { ok: true, content: this.markdown };
      case 'canvases.sections.lookup': {
        if (this.locked === 'lookup') throw new Error('private');
        const { section_types, contains_text } = args.criteria as { section_types: string[]; contains_text: string };
        expect(section_types).toEqual(['h3']);
        if (this.locked && contains_text.startsWith(this.locked)) return { ok: true, sections: [{ id: 'no id' }] };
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
  url: 'https://example.org/widgets/12', command: null, link: null, holds: 'Every order waits for it.' };
const ask = { kind: 'ask', item: 'widgets#13', say: 'Answer which price counts.',
  url: 'https://github.com/example/widgets/issues/13', command: null, link: null, holds: 'The report <draft> waits.' };
/** How many steps each message names. */
const named = () => slack.messages.map((text) => text.split('\n• ').length - 1);
const askStep = '### Do: Answer which price counts.';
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
  write([run, { ...merge, command: 'merge 12' }, { ...ask, link: 'https://example.org/prices' }]);
  await pass();
  expect(slack.markdown).toBe(`## Now

${askStep}

- [ ] Done (step 1)
- [ ] Hand to the agent (step 1)

[Open the page for it](https://example.org/prices).

### Merge 1 change

- [ ] Done (step 2)
- [ ] Hand to the agent (step 2)

Paste this into Terminal:

\`\`\`
merge 12
\`\`\`

- [A wrong price stops the order.](https://example.org/widgets/12)

### Run: The old key stops.

- [ ] Done (step 3)
- [ ] Hand to the agent (step 3)

Takes 2 minutes, e.g. \\[now\\].

[Get the file](https://example.org/keys.sh) first, unless you have it. Paste this into Terminal:

\`\`\`
bash ~/keys.sh
\`\`\`${footer}`);
  expect(named()).toEqual([3]);
  write([ask]);
  await pass();
  expect(slack.markdown).toBe(`## Now\n\n${askStep}\n\n- [ ] Done (step 4)\n- [ ] Hand to the agent (step 4)${footer}`);
  write([]);
  await pass();
  expect(slack.markdown).toBe(`## Now\n\nNothing to do right now.${footer}`);
  expect(slack.title).toBe("Reader's list");
});

it('a change that waits for the reader is hidden, because nobody wrote a sentence for it', async () => {
  write([{ ...merge, say: null, title: 'fix(prices): stop [old] ones', holds: null }, { ...ask, say: null, holds: null }]);
  await pass();
  expect(slack.markdown).toContain('### Merge: fix(prices): stop \\[old\\] ones\n');
  expect(slack.markdown).toContain('### Do: widgets\\#13\n');
});

it('a tick is lost when the page is rewritten, or wakes an open editor', async () => {
  write([ask, merge]);
  await pass();
  slack.tick('Merge: ');
  slack.calls.length = 0;
  await pass(5);
  expect(slack.calls).not.toContain('canvases.edit');
  write([merge], 10);
  await pass(10);
  expect(slack.markdown).toContain('- [x] Done (step 2)');
  expect(slack.markdown).not.toContain('(step 1)');
  // A tick taken back stays off.
  slack.tick('Merge: ', false);
  write([ask, merge], 15);
  await pass(15);
  expect(slack.markdown).toContain('- [ ] Done (step 2)');
  expect(slack.markdown).not.toContain('[x]');
  // In another channel all checkboxes begin anew, and again on the way back.
  slack.tick('Merge: ');
  await pass(20);
  for (const channel of ['COTHER', 'CEXAMPLE']) {
    config.todo!.channel = channel;
    await pass(20);
    expect(slack.markdown).not.toContain('[x]');
  }
});

it('a tick counts for another step, as the page is not the one that was confirmed last, or a note counts as one', async () => {
  const twin = { ...ask, item: 'gears#13', url: 'https://github.com/example/gears/issues/13' };
  write([ask]);
  await pass();
  slack.markdown = slack.markdown.replace('- [ ] Done', '- [x] Done with the bank\n- [ ] Done');
  const ticked = () => state.ticks().filter((tick) => tick.ticked).map(({ words }) => words);
  await pass(5);
  expect(ticked()).toEqual([]);
  // The new page arrives without its confirmation, or it never arrives.
  for (const [at, locked, rows, expected] of [[10, 'reply', [twin], twin], [20, 'edit', [ask], twin]] as const) {
    slack.markdown = slack.markdown.replace('- [x] Done (', '- [ ] Done (');
    slack.locked = locked;
    write([...rows], at);
    await pass(at);
    slack.tick('Do: ');
    await pass(at + 5);
    expect(ticked()).toEqual([expect.stringContaining(expected.url)]);
    slack.locked = '';
  }
});

it('a tick for one command stands at another one that took its place', async () => {
  write([{ ...ask, command: 'first' }]);
  await pass();
  slack.tick('Run: ');
  write([{ ...ask, command: 'second' }]);
  await pass();
  expect(slack.markdown).toContain('- [ ] Done (step 2)');
  // The command that all merges share stands in the settings, not in the file.
  config.todo!.merge = { owner: 'example', command: 'bash yes.sh', note: 'Type all.' };
  write([{ ...merge, url: 'https://github.com/example/widgets/pull/12' }]);
  await pass();
  slack.tick('Merge 1 change');
  config.todo!.merge.command = 'bash no.sh';
  await pass();
  expect(slack.markdown).toContain('- [ ] Done (step 4)');
});

const asked = (at: number) => state.dueReminders(start + at * minute).map(({ note }) => note);

it('a tick is asked about twice, or stays although the step is not done', async () => {
  write([ask, merge]);
  await pass();
  slack.tick('Merge: ');
  slack.calls.length = 0;
  await pass(5);
  // The page is right already, so no open editor is disturbed.
  expect(slack.calls).toEqual(['canvases.getContent', 'chat.postMessage']);
  expect(slack.messages.at(-1)).toBe("I check what you tick on <https://slack.com/docs/TEXAMPLE/FCANVAS|Reader's list> in this thread.");
  const [{ note, ...follow }, ...others] = state.dueReminders(start + 5 * minute) as [{ note: string }, ...unknown[]];
  expect(others).toEqual([]);
  expect(follow).toMatchObject({ channel: 'CEXAMPLE', thread: '2.5', user: 'UREADER' });
  expect(note).toContain(`Step 2: widgets#12, ${merge.url}\nMerge: A wrong price stops the order.\nPress Merge on [`);
  expect(note).not.toContain(ask.url);
  expect(note).toContain('leave its issue open unless your standing instructions say otherwise');

  write([merge], 34);
  await pass(34);
  expect(slack.markdown).toContain('- [x] Done (step 2)');
  expect(asked(34)).toEqual([]);
  // Slack refuses the page without the tick: nobody is asked again.
  slack.locked = 'edit';
  write([merge], 35);
  await pass(35);
  slack.locked = '';
  write([merge], 40);
  await pass(40);
  expect(slack.markdown).toContain('- [ ] Done (step 3)');
  expect(asked(40)).toEqual([]);

  // A new tick is a new question in the same thread, and a tick taken back is none.
  slack.tick('Merge: ');
  await pass(45);
  expect(asked(45)).toHaveLength(1);
  slack.tick('Merge: ', false);
  await pass(50);
  slack.tick('Merge: ');
  await pass(55);
  expect(asked(55)).toHaveLength(1);
  expect(slack.messages).toHaveLength(2);
  // Somebody copies the line of the checkbox and leaves the copy empty.
  slack.markdown = slack.markdown.replace('- [x] Done (step 3)', '- [ ] Done (step 3)\n- [x] Done (step 3)');
  await pass(60);
  expect(asked(60)).toEqual([]);
});

it('a tick counts for a step that left the list and came back, or ends early because Slack was slow', async () => {
  write([ask, merge]);
  await pass();
  slack.tick('Merge: ');
  write([ask], 5);
  await pass(5);
  expect(asked(5)).toHaveLength(1);
  write([ask, merge], 10);
  await pass(10);
  expect(slack.markdown).not.toContain('[x]');
  slack.tick('Merge: ');
  let now = start + 15 * minute;
  // Each look at the clock is a minute later.
  await todoPass(config, state, slack, () => now += minute);
  write([ask, merge], 46);
  await pass(46);
  expect(slack.markdown).toContain('[x]');
  // While Slack refuses the page with the empty checkbox, the old one is still read.
  slack.locked = 'edit';
  write([ask, merge], 50);
  await pass(50);
  slack.tick('Merge: ', false);
  await pass(51);
  slack.tick('Merge: ');
  await pass(52);
  slack.locked = '';
  await pass(53);
  expect(asked(53)).toHaveLength(2);
  expect(slack.markdown).not.toContain('[x]');
  // The page without the step arrives, but not its confirmation.
  slack.tick('Merge: ');
  slack.locked = 'reply';
  write([ask], 54);
  await pass(54);
  slack.locked = '';
  write([ask, merge], 55);
  await pass(55);
  expect(slack.markdown).not.toContain('[x]');
  expect(asked(55)).toHaveLength(1);
});

it('ticks are marked as asked although their question is too long to arrive, or are asked about in another channel', async () => {
  const many = Array.from({ length: 6 }, (_, at) => ({ ...ask, item: `widgets#${at + 20}`, say: 'ä'.repeat(300), command: '€'.repeat(2_000),
    url: `https://github.com/example/widgets/issues/${at + 20}` }));
  write([...many, { ...merge, say: 'This one is longer than any message.', command: '€'.repeat(6_000) }]);
  await pass();
  expect(slack.markdown).toContain('### Merge 1 change\n\nPaste this into Terminal:');
  const tickAll = () => { slack.markdown = slack.markdown.replaceAll('- [ ] Done (', '- [x] Done ('); };
  tickAll();
  slack.locked = 'post';
  await pass(5);
  slack.locked = '';
  config.todo!.channel = 'COTHER';
  await pass(5);
  expect(asked(5)).toEqual([]);
  config.todo!.channel = 'CEXAMPLE';
  await pass(5);
  tickAll();
  for (const at of [10, 15, 20]) await pass(at);
  const notes = asked(20);
  // What a message may hold, less the words around a follow-up.
  for (const note of notes) expect(Buffer.byteLength(note)).toBeLessThan(18_000);
  for (const { url } of many) expect(notes.filter((note) => note.includes(`${url}\nRun: `) && note.includes('€'.repeat(2_000)))).toHaveLength(1);
  // An earlier release gave such a step a checkbox too.
  state.saveTicks('CEXAMPLE/FCANVAS', [{ ...state.numberStep('CEXAMPLE/FCANVAS', '€'.repeat(6_000)), ticked: 1 }]);
  await pass(25);
  const [cut] = asked(25);
  expect(cut).toContain('[Cut here');
  expect(Buffer.byteLength(cut!)).toBeLessThan(18_000);
});

it('a tick is forgotten, as its step leaves the list, the page comes back empty or the thread cannot be opened', async () => {
  write([ask, merge]);
  await pass();
  slack.tick('Merge: ');
  slack.locked = 'post';
  write([ask], 5);
  await pass(5);
  expect(passStatus()).toBe('failed');
  expect(slack.markdown).not.toContain('Press Merge');
  slack.markdown = '';
  // However long it takes.
  write([ask], 50);
  await pass(50);
  expect(asked(50)).toEqual([]);
  // The same step comes back before that.
  write([ask, merge], 52);
  await pass(52);
  expect(slack.markdown).not.toContain('[x]');
  slack.locked = '';
  await pass(55);
  expect(passStatus()).toBe('finished');
  expect(asked(55)).toEqual([expect.stringContaining(merge.url)]);
  write([ask, merge], 60);
  await pass(60);
  expect(slack.markdown).not.toContain('[x]');
  expect(asked(60)).toEqual([]);
});

it('a link leads to the heading of another step, to one of an old page, or keeps the list away', async () => {
  const links = () => state.todoSteps('FCANVAS').map(({ item, section }) => [item, section]);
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
  // Somebody removes one of the two headings.
  slack.markdown = slack.markdown.replace(askStep, '');
  await pass();
  expect(links()).toEqual([['widgets#13', null], ['gears#13', null]]);
  // One that reads the same takes the place of another, and a page that Slack doesn't confirm has no links.
  write([ask]);
  await pass();
  write([twin]);
  await pass();
  expect(links()).toEqual([['gears#13', 'temp:C:5-0']]);
  expect(state.todoSteps('FOTHER')).toEqual([]);
  // A release without links has rewritten the page.
  state.saveTodo({ ...state.todo()!, text: 'The page of the old release' });
  expect(links()).toEqual([]);
  slack.locked = 'edit';
  write([merge]);
  await pass();
  expect(links()).toEqual([]);
});

it('the reader pastes a command per merge, ticks each of them, or takes one without a command for merged', async () => {
  config.todo!.merge = { owner: 'example', command: 'bash yes.sh', note: "Type all. The site's own button doesn't count." };
  const pull = (owner: string, number: number) => ({ ...merge, item: `widgets#${number}`, command: `merge ${owner} ${number}`,
    url: `https://github.com/${owner}/widgets/pull/${number}` });
  write([pull('example', 12), { ...pull('Example', 5), url: 'https://github.com/Example/gears/pull/5#top' }]);
  await pass();
  expect(slack.markdown).toContain(
    "```\nbash yes.sh widgets/12 gears/5\n```\n\nType all. The site's own button doesn't count.");
  expect(slack.markdown).not.toContain('Press Merge');
  // The shared command can't say whose widgets/12 it means.
  write([pull('example', 12), { ...pull('other', 12), say: 'The [old] key stops. It can\'t be undone.' }]);
  await pass();
  expect(slack.markdown).toMatch(new RegExp('## Now\\n\\n### Merge 2 changes\\n\\n- \\[ \\] Done \\(step \\d+\\)\\n- \\[ \\] Hand to the agent \\(step \\d+\\)\\n\\nPaste this into Terminal:\\n\\n```\\n'
    + 'bash yes.sh widgets/12\\nmerge other 12\\n```\\n\\nType all.*\\n\\n- \\[A wrong price stops the order.\\]\\(.*example/widgets/pull/12\\)\\n'
    + "- \\[The .*old.* key stops.\\]\\(.*other/widgets/pull/12\\) It can't be undone.\\n"));
  expect(state.todoSteps('FCANVAS').map(({ section }) => section)).toEqual(['temp:C:2-0', 'temp:C:2-0']);
  write([pull('example', 12), { ...pull('other', 12), command: null }]);
  await pass();
  expect(slack.markdown).toContain('### Merge 1 change\n');
  expect(slack.markdown).toContain('Press Merge on [the page of the change](https://github.com/other/widgets/pull/12).');
  delete config.todo!.merge;
  write([merge, { ...merge, item: 'gears#5', url: 'https://example.org/gears/5', command: 'merge 5' }]);
  await pass();
  expect(slack.markdown).toContain('```\nmerge 5\n```');
  write([merge]);
  await pass();
  expect(slack.markdown).not.toContain('paste');
});

it('a tick on all merges passes to those that are still to do, or is never asked about', async () => {
  const three = [1, 2, 3].map((number) => ({ ...merge, item: `widgets#${number}`, url: `https://example.org/widgets/${number}`, command: `merge ${number}` }));
  write(three);
  await pass();
  slack.tick('Merge 3 changes');
  write(three.slice(1), 5);
  await pass(5);
  expect(slack.markdown).toMatch(/### Merge 2 changes\n\n- \[ \]/);
  expect(asked(5)).toEqual([expect.stringContaining('merge 1')]);
  write([], 10);
  await pass(10);
  expect(slack.markdown).not.toContain('Done (');
  expect(asked(10)).toEqual([]);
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

- Mon, Mar 2, 8:30 AM · **Merge:** [A wrong price stops the order.](https://example.org/widgets/12)${footer}`);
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
  expect(slack.markdown).not.toContain('Press Merge');
});

it('one heading that Slack cannot find keeps the links of the others away, or two steps that change places keep their old links', async () => {
  const links = () => state.todoSteps('FCANVAS').map(({ page, section }) => [page, section]);
  const other = { ...ask, url: 'https://github.com/other/widgets/issues/13', say: 'Send the letter.', command: 'send' };
  slack.locked = 'Do: ';
  write([ask, other]);
  await pass();
  expect(links()).toEqual([[ask.url, null], [other.url, 'temp:C:1-1']]);
  slack.locked = '';
  write([{ ...other, url: ask.url }, { ...ask, url: other.url }]);
  await pass();
  expect(links()).toEqual([[ask.url, 'temp:C:2-1'], [other.url, 'temp:C:2-0']]);
});

it('a request or a job answers without the address of a step', async () => {
  write([ask, merge]);
  await pass();
  state.saveTodoSteps(state.todo()!.text, state.todoSteps('FCANVAS').map((step) => step.item === merge.item ? { ...step, section: null } : step));
  const model = vi.fn<Router>(async () => ({ reply: 'Done.', served: 'example' }));
  const note = `[Program note, not the person's words. Links to the steps on the to-do list:\n`
    + `- widgets#13 (${ask.url}): https://slack.com/docs/TEXAMPLE/FCANVAS?focus_section_id=temp:C:1-0]\n\n`;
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
  expect(slack.markdown).toBe(`## Now\n\n${askStep}\n\n- [ ] Done (step 1)\n- [ ] Hand to the agent (step 1)\n\n${askStep}\n\n- [ ] Done (step 2)\n- [ ] Hand to the agent (step 2)${footer}`);
  write([ask], 30);
  await pass(30);
  write([ask, { ...other, url: 'https://github.com/third/widgets/issues/13' }], 60);
  await pass(60);
  expect(named()).toEqual([2, 1]);
  // Both headings read alike, so Slack can't tell them apart.
  expect(slack.messages[0]).toContain(`<${ask.url}|`);
  expect(slack.messages[0]).toContain(`<${other.url}|`);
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
  expect(slack.markdown).toContain('Press Merge on [the page of the change]');
  slack.locked = '';
  write([ask], 50);
  await pass(50);
  expect(slack.markdown).not.toContain('Press Merge');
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

it('the reader is called for a step that can wait, outside his hours, twice, or never because Slack failed once', async () => {
  const waits = { ...merge, item: 'widgets#14', say: 'The help page is shorter.', url: 'https://example.org/widgets/14', holds: null };
  write([merge], -5);
  await pass(-5);
  expect(slack.messages).toEqual([]);
  write([waits, merge]);
  await pass();
  await pass();
  expect(slack.messages).toEqual(['<@UREADER> Work waits for you:\n'
    + '• <https://slack.com/docs/TEXAMPLE/FCANVAS?focus_section_id=temp:C:2-1|Merge: A wrong price stops the order.> Every order waits for it.']);
  write([waits, merge, ask]);
  await pass(29);
  expect(slack.messages).toHaveLength(1);
  slack.locked = 'post';
  await pass(30);
  expect(log.warn).toHaveBeenCalledWith(expect.objectContaining({ error: 'todo_pass_failed' }));
  slack.locked = '';
  await pass(35);
  await pass(70);
  expect(slack.messages).toHaveLength(3);
  expect(slack.messages[2]).toMatch(/^<@UREADER> Work waits for you:\n• <[^|]+\|Do: Answer which price counts\.> The report &lt;draft&gt; waits\.$/);
  write([{ ...waits, holds: 'The night run waits for it.' }], 480);
  await pass(480);
  expect(slack.messages).toHaveLength(3);
});

it('a step is never called for, because a message with all of them is too long for Slack', async () => {
  const many = Array.from({ length: 80 }, (_, n) => ({ ...merge, item: `widgets#${n + 1}`, url: `https://example.org/widgets/${n + 1}`,
    say: `${n + 1} ${'&'.repeat(200)}`, holds: 'x'.repeat(300) }));
  write(many);
  await pass();
  await pass(30);
  write(many, 60);
  await pass(60);
  expect(Math.max(...slack.messages.map((text) => text.length))).toBeLessThan(40_000);
  expect(named().reduce((sum, n) => sum + n)).toBe(80);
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


const key = { ...ask, say: 'Make the new key.', command: 'make key' };
const back = 'The script used the wrong sign-in.';

it('a hand-over is taken for Done, asked twice, or left on a step after half an hour', async () => {
  write([ask, { ...merge, command: 'merge 12' }, { ...key, url: 'https://example.org/other' }]);
  await pass();
  write([key], 5);
  await pass(5);
  expect(slack.markdown).toContain('### Run: Make the new key.\n\n- [ ] Done (step 4)\n- [ ] Hand to the agent (step 4)');
  slack.markdown = slack.markdown.replace('[ ] Hand', '[x] Hand');
  await pass(10);
  const notes = asked(10);
  expect(notes).toHaveLength(1);
  expect(notes[0]).toContain(`Step 4: widgets#13, ${key.url}\nRun: Make the new key.`);
  expect(notes[0]).toContain('make key');
  expect(notes[0]).toContain('never an approval');
  expect(notes[0]).toContain('have it repaired');
  state.close();
  state = new State(config);
  await pass(15);
  slack.markdown += '\n- [ ] Hand to the agent (step 4)';
  write([key, merge], 20);
  await pass(20);
  expect(slack.markdown).toContain('[x] Hand to the agent (step 4)');
  expect(asked(20)).toEqual([]);
  write([key], 40);
  await pass(40);
  expect(slack.markdown).toContain('- [ ] Done (step 6)\n- [ ] Hand to the agent (step 6)');
  expect(asked(40)).toEqual([]);
});

it('both boxes ask to close the issue, or the file asks again after a lost write reply', async () => {
  write([key]);
  await pass();
  slack.markdown = slack.markdown.replaceAll('[ ]', '[x]');
  await pass(5);
  const notes = asked(5);
  expect(notes).toEqual([expect.stringContaining('who repairs it')]);
  expect(notes[0]).not.toContain('Close the issue');
  slack.markdown = slack.markdown.replaceAll('[x]', '[ ]');
  await pass(7);
  slack.locked = 'reply';
  write([{ ...key, agent: true }], 10);
  await pass(10);
  state.close();
  state = new State(config);
  slack.locked = '';
  await pass(15);
  expect(asked(15)).toEqual([]);
  write([{ ...key, back }], 20);
  await pass(20);
  expect(slack.markdown).toContain(`- [ ] Done (step 2)\n- [ ] Hand to the agent (step 2)\n\nRepaired: ${back}`);
  write([key], 25);
  await pass(25);
  expect(slack.markdown).toContain('Done (step 3)');
});

it('a reported failure is lost on restart, calls the reader, or hides a later failure of the same item', async () => {
  write([{ ...key, agent: true }]);
  slack.locked = 'reply';
  await pass();
  expect(slack.markdown).toBe(`## Now\n\nNothing to do right now.\n\n## An agent is on it\n\n- **Run:** Make the new key.${footer}`);
  state.close();
  state = new State(config);
  slack.locked = '';
  await pass(5);
  expect(asked(5)).toEqual([expect.stringContaining('make key')]);
  expect(state.todoSteps('FCANVAS')).toEqual([]);
  write([{ ...key, agent: true, say: 'Try again.' }], 10);
  await pass(10);
  expect(asked(10)).toEqual([]);
  expect(named()).toEqual([0]);
  write([{ ...key, agent: false, back }], 15);
  await pass(15);
  expect(named()).toEqual([0, 1]);
  write([{ ...key, agent: true }], 20);
  await pass(20);
  expect(asked(20)).toEqual([expect.stringContaining('who repairs it')]);
  await pass(25);
  expect(asked(25)).toEqual([]);
});

it('a merge handed over with the others stays in the command or asks twice', async () => {
  config.todo!.merge = { owner: 'example', command: 'merge', note: 'Check first.' };
  const one = { ...merge, url: 'https://github.com/example/widgets/pull/12' };
  const two = { ...merge, item: 'widgets#14', url: 'https://github.com/example/widgets/pull/14' };
  write([one, two]);
  await pass();
  slack.markdown = slack.markdown.replace('[ ] Hand', '[x] Hand');
  write([one, { ...two, agent: true }], 5);
  await pass(5);
  expect(slack.markdown).toContain('### Merge 1 change\n');
  expect(slack.markdown).toContain('merge widgets/12\n');
  expect(state.todoSteps('FCANVAS').map(({ page }) => page)).toEqual([one.url]);
  const notes = asked(5);
  expect(notes).toEqual([expect.stringContaining('merge widgets/12 widgets/14')]);
  expect(notes[0]!.match(/Step \d+:/g)).toHaveLength(1);
});

it('an upgrade forgets either an answered tick or a question whose step left the list', async () => {
  state.close();
  const db = new DatabaseSync(config.state_path);
  db.exec(`
    ALTER TABLE todo_ticks DROP COLUMN hand;
    ALTER TABLE todo_ticks DROP COLUMN handed;
    ALTER TABLE todo_ticks DROP COLUMN pages;
    ALTER TABLE todo_questions DROP COLUMN hand;
    DROP TABLE todo_agents;
    INSERT INTO todo_ticks VALUES (4, 'CEXAMPLE/FCANVAS', 'Old step', ${start});
    INSERT INTO todo_questions VALUES (3, 'CEXAMPLE/FCANVAS', 'Earlier step');
  `);
  db.close();
  state = new State(config);
  expect(state.ticks()).toMatchObject([{ number: 4, ticked: start, hand: 0 }]);
  write([]);
  await pass();
  expect(asked(0)).toEqual([expect.stringContaining('Step 3: Earlier step')]);
});

it('a failed step is also sent for closure while its Done question waits', async () => {
  write([key]);
  await pass();
  slack.tick('Run: ');
  slack.locked = 'post';
  await pass(5);
  write([{ ...key, agent: true }], 10);
  slack.locked = '';
  await pass(10);
  const notes = asked(10);
  expect(notes).toEqual([expect.stringContaining('Step 1: widgets#13')]);
  expect(notes[0]).toContain('who repairs it');
  expect(notes[0]).not.toContain('Close the issue');
});

it('a malformed repair or owner replaces the last good page', async () => {
  write([key]);
  await pass();
  const original = slack.markdown;
  for (const change of [{ back: 'broken\nline' }, { back: 'x'.repeat(301) }, { agent: 'true' }]) {
    write([{ ...key, ...change }], 5);
    await pass(5);
    expect(passStatus()).toBe('skipped');
    expect(slack.markdown).toBe(original);
  }
});

it('a retired hand-over hides a new failure after the reply for the repaired page was lost', async () => {
  write([key]);
  await pass();
  slack.markdown = slack.markdown.replace('[ ] Hand', '[x] Hand');
  await pass(5);
  expect(asked(5)).toHaveLength(1);
  slack.locked = 'reply';
  write([{ ...key, back }], 10);
  await pass(10);
  slack.locked = '';
  write([{ ...key, back, agent: true }], 15);
  await pass(15);
  expect(asked(15)).toEqual([expect.stringContaining(`Repaired: ${back}`)]);
});

it('a repair moves to another pull request but keeps the old merge tick', async () => {
  const one = { ...merge, command: 'merge 12' };
  const two = { ...merge, item: 'widgets#14', url: 'https://example.org/widgets/14', command: 'merge 14' };
  write([{ ...one, back }, two]);
  await pass();
  slack.tick('Merge 2 changes');
  write([one, { ...two, back }], 5);
  await pass(5);
  expect(slack.markdown).toContain('- [ ] Done (step 2)');
  expect(slack.markdown).toContain(`(${two.url}) Repaired: ${back}`);
});

it('a note after a checkbox or a split label counts as a hand-over', async () => {
  write([key]);
  await pass();
  slack.markdown = slack.markdown.replace('- [ ] Hand to the agent (step 1)',
    '- [x] Hand to the agent (step 1) later\n- [x]\nHand to the agent (step 1)');
  await pass(5);
  expect(asked(5)).toEqual([]);
});

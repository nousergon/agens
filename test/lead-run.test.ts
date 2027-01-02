import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SandboxManager } from '@anthropic-ai/sandbox-runtime';
import { z } from 'zod';
import { showAll } from '../src/act.js';
import { lastAttempt, ModelError } from '../src/errors.js';
import * as bash from '../src/bash.js';
import type { Toolbox } from '../src/bash.js';
import { Catalog } from '../src/catalog.js';
import { withLeadModels } from '../src/tools/lead-model.js';
import { homeView } from '../src/home.js';
import { loadConfig } from '../src/config.js';
import type { Config } from '../src/config.js';
import { check, Fires, notices, openItems, queue, settle, start } from '../src/lead.js';
import { leadRun, leadRunCommand, plan as planSchema } from '../src/lead-run.js';
import { Proposals } from '../src/proposal.js';
import type { Router } from '../src/router.js';
import { log } from '../src/runtime.js';
import { job } from '../src/job.js';
import { keepNotices } from '../src/slack.js';
import { State } from '../src/state.js';

let folder: string;
let config: Config;
let state: State;
let fires: Fires;
const track = { runner: 'api' as const, repo: 'example/strategy', number: 7 };
const create = { kind: 'create_issue', title: 'Fix the example', body: 'Closes #12', labels: ['bug'] };
const plan = (actions: unknown[] = [create], fields: Record<string, unknown> = {}) =>
  JSON.stringify({ actions, stopped: 'Done after one item.', ...fields });
const answer = (text: string) => vi.fn<Router>(async () => ({ reply: text, served: 'example-served' }));
const replyHeading = '\n\n## Reply format\n';
const planJson = JSON.stringify(z.toJSONSchema(planSchema));
const sandbox = () => {
  const exec = vi.fn(async () => ({ exit: 0, stdout: '', stderr: '' }));
  return { exec, tools: () => ({}), max_steps: 1, close: async () => {},
    failures: () => ({ failed: 0, window_s: 0, last: '' }) } as unknown as Toolbox & { exec: typeof exec };
};
const out = () => config.leads!.run!.out_path;

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'agens-lead-run-'));
  const brief = 'Plan the next issue changes for your track.';
  writeFileSync(join(folder, 'brief.md'), brief);
  mkdirSync(join(folder, 'work'));
  config = {
    workspace: 'TEXAMPLE', app: 'AEXAMPLE', bot_user: 'UBOT', users: ['UREADER'], channels: ['CEXAMPLE'],
    state_path: join(folder, 'state.db'), context_path: join(folder, 'role.md'), context_sha256: '',
    router: { base_url: 'https://router.example/v1', key_env: 'EXAMPLE_KEY', model: 'example-model' },
    bash: { workdir: join(folder, 'work') } as Config['bash'],
    leads: { tracks: [track], authors: ['lead-bot'], silent_minutes: 60, max_live: 1, max_runs_per_day: 40,
      run: { brief_path: join(folder, 'brief.md'), brief_sha256: createHash('sha256').update(brief).digest('hex'),
        timeout_s: 600, out_path: join(folder, 'out'), workdir: join(folder, 'leads'), max_steps: 50 } },
  };
  state = new State(config);
  fires = new Fires(config.state_path);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  fires.close();
  state.close();
  rmSync(folder, { recursive: true, force: true });
});

it('an api start takes the lease and leaves a start file for the host; an unwritable one frees the lease', () => {
  const run = queue(config.leads!, fires, track, 0);
  expect(run.status).toBe('running');
  expect(JSON.parse(readFileSync(join(out(), `start-${run.fire_id}.json`), 'utf8'))).toEqual(
    { fire: run.fire_id, track: 'example/strategy#7' });
  expect(() => queue(config.leads!, fires, track, 1)).toThrow('lead_running');
  fires.move(run.fire_id, ['running'], 'ended', { ended_at: 2 });
  rmSync(out(), { recursive: true });
  writeFileSync(out(), '');
  const lost = queue(config.leads!, fires, track, 3);
  expect([lost.status, lost.error, fires.live()]).toEqual(['failed', 'start_unwritten', []]);
});

it('lead_run_without_its_number', async () => {
  const proposals = new Proposals(config.state_path);
  try {
    const row = proposals.add('Ev-runs', JSON.stringify({ kind: 'lead_start', repo: track.repo, number: track.number, runs: 20 }),
      { channel: 'C', thread: '1' }, 0, 60_000)!;
    proposals.setCard(row.id, '100.000001');
    proposals.decide(row.id, 'approved', 'UAPPROVER', 0);
    expect(await start(config.leads!, fires, proposals, () => { throw new Error('api runs need no routine'); }, 0)).toBe(true);
    for (const run of [1, 2, 3]) {
      const fire = fires.ofProposal(row.id)[run - 1]!.fire_id;
      expect(JSON.parse(readFileSync(join(out(), `start-${fire}.json`), 'utf8'))).toEqual(
        { fire, track: 'example/strategy#7', run, runs: 20 });
      if (run === 3) break;
      fires.move(fire, ['running'], 'ended', { ended_at: (run - 1) * 86_400_000 });
      writeFileSync(join(out(), `outcome-${fire}.json`), JSON.stringify({ fire, outcome: 'applied' }));
      expect(await check(config.leads!, fires, async () => [], async () => 0, run * 86_400_000, proposals)).toBe(true);
    }
  } finally {
    proposals.close();
  }
});

it.each([
  ['Needs an operator decision on mail.', 12, 'Needs an operator decision on mail.'],
  ['needs_decision #3: Keep the old mail?', 3, 'Keep the old mail?'],
  ['decision: ' + 'a'.repeat(301), 12, 'a'.repeat(300)],
] as const)('an api question keeps its words and records its item for %s', async (stopped, item, question) => {
  const run = queue(config.leads!, fires, track, 0);
  const model = answer(plan([{ kind: 'comment', number: 12, body: 'Waiting.' }], { stopped }));
  expect(await leadRun(config, fires, state, model, sandbox(), run.fire_id)).toBe(true);
  const post = vi.fn(async () => {});
  await notices(config.leads!, fires, post);
  expect(post).toHaveBeenCalledExactlyOnceWith(
    `The lead of example/strategy#7 has a question: ${question} https://github.com/example/strategy/issues/7`
    + ' It starts again with a new approval.');
  expect(fires.sinceSuccess('example/strategy#7')[0]).toMatchObject({ item });
});

it.each(['applied', 'planned'] as const)('an empty %s plan says why it changed nothing in its card thread', async (outcome) => {
  const proposals = new Proposals(config.state_path);
  try {
    const now = Date.now();
    const row = proposals.add('Ev-empty', JSON.stringify({ kind: 'lead_start', repo: track.repo, number: track.number }),
      { channel: 'C', thread: '1' }, now, now + 60_000)!;
    proposals.setCard(row.id, '100.000001');
    proposals.decide(row.id, 'approved', 'UAPPROVER', now);
    expect(await start(config.leads!, fires, proposals, () => { throw new Error('api runs need no routine'); }, now)).toBe(true);
    const [run] = fires.ofProposal(row.id);
    expect(fires.claimRun(run!.fire_id, now)).toBe(true);
    const stopped = 'Waiting for <!channel> & <https://example.test|review> or https://example.test.';
    expect(await leadRun(config, fires, state, answer(plan([], { stopped })), sandbox(), run!.fire_id)).toBe(true);
    writeFileSync(join(out(), `outcome-${run!.fire_id}.json`), JSON.stringify({ fire: run!.fire_id, outcome }));
    expect(await check(config.leads!, fires, async () => [], async () => 3)).toBe(true);
    const posted = vi.fn(async () => ({ ts: '2' }))
      .mockResolvedValueOnce({ ts: '1' }).mockRejectedValueOnce(new Error('Slack unavailable'));
    const update = vi.fn(async () => ({ ok: true }));
    const client = { chat: { postMessage: posted, update } };
    expect(await showAll(config, proposals, client, Date.now(), fires)).toBe(false);
    expect(await showAll(config, proposals, client, Date.now(), fires)).toBe(true);
    expect(await showAll(config, proposals, client, Date.now(), fires)).toBe(true);
    expect(posted).toHaveBeenCalledTimes(3);
    expect(posted).toHaveBeenLastCalledWith({ channel: 'C', thread_ts: '100.000001', parse: 'none',
      mrkdwn: false, unfurl_links: false, unfurl_media: false,
      text: 'Waiting for &lt;!channel&gt; &amp; &lt;https://example.test|review&gt; or https://example.test. '
        + 'That was the last approved run.' });
  } finally {
    proposals.close();
  }
});

it('lead_prompt_carries_plan_schema: the model gets the same schema used to validate its reply', async () => {
  const run = queue(config.leads!, fires, track, 0);
  const model = answer(plan());
  expect(await leadRun(config, fires, state, model, sandbox(), run.fire_id)).toBe(true);
  const prompt = model.mock.calls[0]![0][0]!.content;
  expect(prompt.split(planJson)).toHaveLength(2);
  expect(prompt).toContain(replyHeading);
  expect(prompt).toContain('`more`: true only if there is work that you could plan now and had no room for');
  expect(prompt.indexOf(replyHeading)).toBeLessThan(prompt.indexOf(planJson));
});

it.each(['Plan the next issue changes.', 'Plan. '.repeat(1_667).slice(0, 10_000)])(
  'schema_section_follows_the_brief: the reply format follows the full brief (case %#)', async (brief) => {
    const settings = config.leads!.run!;
    writeFileSync(settings.brief_path, brief);
    settings.brief_sha256 = createHash('sha256').update(brief).digest('hex');
    const run = queue(config.leads!, fires, track, 0);
    const model = answer(plan());
    expect(await leadRun(config, fires, state, model, sandbox(), run.fire_id)).toBe(true);
    const prompt = model.mock.calls[0]![0][0]!.content;
    expect(prompt.split(replyHeading)).toHaveLength(2);
    expect(prompt.startsWith(brief)).toBe(true);
    expect(prompt.indexOf(replyHeading)).toBeGreaterThanOrEqual(brief.length);
    expect(prompt.endsWith(planJson)).toBe(true);
  });

it('a run writes its plan for the host, copies no planted bundle, runs no git command, then ends its fire', async () => {
  const run = queue(config.leads!, fires, track, 0);
  writeFileSync(join(config.bash!.workdir, `${run.fire_id}.bundle`), 'not a bundle');
  const box = sandbox();
  const actions = [
    create,
    { kind: 'edit_issue', number: 12, body: 'Updated body', labels_add: ['ready'], labels_remove: ['bug'] },
    { kind: 'comment', number: 12, body: 'Looks good.' },
    { kind: 'blocked_by', number: 12, by: 13 },
  ];
  expect(await leadRun(config, fires, state, answer('```json\n' + plan(actions, { more: true }) + '\n```'), box, run.fire_id)).toBe(true);
  expect(box.exec).not.toHaveBeenCalled();
  expect(existsSync(join(out(), `${run.fire_id}.bundle`))).toBe(false);
  expect(JSON.parse(readFileSync(join(out(), `${run.fire_id}.json`), 'utf8'))).toEqual(
    { fire: run.fire_id, track: 'example/strategy#7', served: 'example-served', actions, stopped: 'Done after one item.' });
  expect(fires.get(run.fire_id)).toMatchObject({ status: 'ended', more: 1, action_count: actions.length, stopped: 'Done after one item.' });
});

it('a row that a later run can plan starts that run, whatever the lead says about more', async () => {
  const run = queue(config.leads!, fires, track, 0);
  const rows = [{ item: '#4', state: 'waits', on: '#3' }, { item: '#5', state: 'next' }];
  expect(await leadRun(config, fires, state, answer(plan([create], { more: false, rows })), sandbox(), run.fire_id)).toBe(true);
  expect(fires.get(run.fire_id)).toMatchObject({ status: 'ended', more: 1 });
});

it('a run forgets which issues its waiting rows name, or takes a person for one', async () => {
  const of = async (rows: object[] | undefined) => {
    const run = queue(config.leads!, fires, track, 0);
    expect(await leadRun(config, fires, state, answer(plan([create], rows ? { rows } : {})), sandbox(), run.fire_id)).toBe(true);
    return fires.get(run.fire_id)!.awaits;
  };
  const waits = ['#13', 'app#7', 'Brian', 'Other/App#9 and #13, then v2#x', ''].map((on) => ({ item: 'x', state: 'waits', on }));
  const others = [{ item: 'x', state: 'waits' }, { item: 'x', state: 'person', on: '#14' }];
  expect(JSON.parse((await of([...waits, ...others]))!)).toEqual(['example/strategy#13', 'example/app#7', 'other/app#9']);
  expect(await of(others)).toBe('[]');
  for (const none of [[], undefined]) expect(await of(none)).toBeNull();
});

const multi = { ...track, repo: 'example/plan', repos: ['example/app'] };
const blocked = { kind: 'blocked_by', number: 12, by: 13 };

it('a track can plan actions and blockers across its repositories and wakes only for changes there', async () => {
  const leads = config.leads!;
  leads.tracks = [multi];
  const proposals = new Proposals(config.state_path);
  try {
    const now = Date.now();
    const row = proposals.add('Ev-multi', JSON.stringify({ kind: 'lead_start', repo: multi.repo, number: 7, runs: 2 }),
      { channel: 'C', thread: '1' }, now, now + 60_000)!;
    proposals.setCard(row.id, '100.000001');
    proposals.decide(row.id, 'approved', 'UAPPROVER', now);
    expect(await start(leads, fires, proposals, () => { throw new Error('api runs need no routine'); }, now)).toBe(true);
    const fire = fires.ofProposal(row.id)[0]!.fire_id;
    expect(fires.claimRun(fire, now)).toBe(true);
    const actions = [{ ...create, repo: 'example/app' }, { ...blocked, by_repo: 'example/app' },
      { ...blocked, repo: 'example/app' }, { ...blocked, repo: 'example/app', by_repo: multi.repo }];
    const model = answer(plan(actions, { repo: multi.repo }));
    expect(await leadRun(config, fires, state, model, sandbox(), fire)).toBe(true);
    expect(model.mock.calls[0]![0][0]!.content).toContain('"repos":["example/app"]');
    expect(JSON.parse(readFileSync(join(out(), `${fire}.json`), 'utf8')).actions).toEqual(actions);
    writeFileSync(join(out(), `outcome-${fire}.json`), JSON.stringify({ fire, outcome: 'applied' }));

    const item = (repo: string, day: number) => ({ state: 'open', repository_url: `https://api.github.com/repos/example/${repo}`,
      number: 8, user: { login: 'lead-bot' }, created_at: new Date(now).toISOString(),
      updated_at: new Date(now + (day - 1) * 60_000).toISOString() });
    const fetch = vi.spyOn(globalThis, 'fetch');
    for (const [app, other, runs] of [[1, 1, 1], [1, 2, 1], [2, 2, 2]] as const) {
      fetch.mockResolvedValueOnce(Response.json([item('plan', 1), item('app', app), item('other', other)]));
      const comments = vi.fn(async () => [{ author: 'person', at: now + 60_000, body: 'Ready.' }]);
      expect(await check(leads, fires, comments, openItems(async () => 'token'), now + 21 * 60_000, proposals)).toBe(true);
      expect(comments).toHaveBeenCalledTimes(app - 1);
      expect(fires.get(fire)!.open_items).toBe(2);
      expect(fires.ofProposal(row.id)).toHaveLength(runs);
    }
    const next = fires.ofProposal(row.id)[1]!;
    const continuation = answer(plan());
    expect(await leadRun(config, fires, state, continuation, sandbox(), next.fire_id)).toBe(true);
    expect(continuation.mock.calls[0]![0][0]!.content).toContain('"reasons":[{"reason":"answered","item":"example/app#8"}]');
  } finally {
    proposals.close();
  }
});

it('extra repositories never widen the plan repo or allow unlisted actions and blockers', async () => {
  config.leads!.tracks = [multi];
  const warn = vi.spyOn(log, 'warn');
  for (const [text, issue] of [
    [plan([create], { repo: 'example/app' }), 'repo: other_repo'],
    [plan([{ ...create, repo: 'example/other' }]), 'actions.0.repo: other_repo'],
    [plan([{ ...blocked, by_repo: 'example/other' }]), 'actions.0.by_repo: other_repo'],
  ] as const) {
    const run = queue(config.leads!, fires, multi, 0);
    expect(await leadRun(config, fires, state, answer(text), sandbox(), run.fire_id)).toBe(false);
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ fire: run.fire_id, issues: [issue] }));
  }
});

it('a run whose reply is not a valid plan for its track, or names another repository, hands the host nothing and fails its fire', async () => {
  const cases: [string, string, string][] = [
    ['an action on another repository', plan([create, { ...create, repo: 'example/other' }]), 'actions.1.repo: other_repo'],
    ['a plan naming another repository', plan([create], { repo: 'example/other' }), 'repo: other_repo'],
    ['a non-boolean continuation', plan([create], { more: 'yes' }), 'more: invalid_type'],
    ['an unknown action', plan([{ kind: 'delete_issue', number: 12 }]), 'actions.0.kind: invalid_union'],
    ['a comment with no body', plan([{ kind: 'comment', number: 12 }]), 'actions.0.body: invalid_type'],
    ['more than 20 actions', plan(Array.from({ length: 21 }, () => ({ kind: 'comment', number: 12, body: 'Hi' }))), 'actions: too_big'],
    ['a reply that is not the plan', 'I could not finish.', '.: json_unparsed'],
    ['a plan with extra fields', plan([create], { extra: true }), '.: unrecognized_keys'],
    ['an action with extra fields', plan([{ ...create, extra: true }]), 'actions.0: unrecognized_keys'],
  ];
  const warn = vi.spyOn(log, 'warn');
  for (const [name, text, issue] of cases) {
    const run = queue(config.leads!, fires, track, 0);
    const box = sandbox();
    expect(await leadRun(config, fires, state, answer(text), box, run.fire_id), name).toBe(false);
    expect(box.exec, name).not.toHaveBeenCalled();
    expect(existsSync(join(out(), `${run.fire_id}.json`)), name).toBe(false);
    expect(fires.get(run.fire_id), name).toMatchObject({ status: 'failed', error: 'lead_reply_invalid',
      stopped: null, action_count: null });
    expect(warn, name).toHaveBeenCalledWith(expect.objectContaining(
      { event: 'lead_reply_invalid', fire: run.fire_id, issues: expect.arrayContaining([issue]) }));
  }
});

it('dependency, initialization, probe and proxy failures reach the fire and its card thread without diagnostic paths', async () => {
  for (const name of ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy']) vi.stubEnv(name, undefined);
  config.context_path = config.leads!.run!.brief_path;
  config.context_sha256 = config.leads!.run!.brief_sha256;
  Object.assign(config.bash!, { allow_hosts: ['example.com'], read_paths: [], env: {}, timeout_s: 3, memory_mb: 256 });
  const dependencies = vi.spyOn(SandboxManager, 'checkDependencies');
  const initialize = vi.spyOn(SandboxManager, 'initialize').mockResolvedValue();
  vi.spyOn(SandboxManager, 'updateConfig').mockImplementation(() => {});
  const wrap = vi.spyOn(SandboxManager, 'wrapWithSandboxArgv');
  const proposals = new Proposals(config.state_path);
  try {
    for (const [step, reason] of [
      ['dependencies', 'socat_missing'],
      ['initialize', 'other'],
      ['probe', 'nested_userns_refused'],
      ['proxy', 'proxy_unreachable'],
    ] as const) {
      dependencies.mockReturnValue({ errors: step === 'dependencies' ? ['socat not installed'] : [], warnings: [] });
      if (step === 'initialize') initialize.mockRejectedValueOnce(new Error(`unexpected failure at ${folder}`));
      // A failed namespace probe, or a successful probe followed by a proxy check with no 403 response.
      wrap.mockResolvedValue({ env: {},
        argv: step === 'probe' ? ['/bin/sh', '-c', 'echo nested userns >&2; exit 1'] : ['/bin/true'] });

      const row = proposals.add(`Ev-${step}`, JSON.stringify({ kind: 'lead_start', repo: track.repo, number: track.number }),
        { channel: 'C', thread: '1' }, 0, Number.MAX_SAFE_INTEGER)!;
      proposals.setCard(row.id, '100.000001');
      proposals.decide(row.id, 'approved', 'UAPPROVER', 0);
      const run = queue(config.leads!, fires, track, 0, row.id);
      const failed = await leadRunCommand(config, join(folder, 'config.json'), run.fire_id).catch((caught: unknown) => caught);
      expect(failed).toMatchObject({ message: 'bash_sandbox_unavailable', step, reason });
      expect(failed).not.toHaveProperty('unmatched');
      expect(JSON.stringify(failed)).not.toContain(folder);
      expect(fires.get(run.fire_id)).toMatchObject({ status: 'failed', error: 'bash_sandbox_unavailable',
        error_detail: `${step}, ${reason}` });
      const posted = vi.fn(async () => ({ ts: '2' }));
      const update = vi.fn(async () => ({ ok: true }));
      expect(await showAll(config, proposals, { chat: { postMessage: posted, update } }, 1, fires)).toBe(true);
      expect(posted).toHaveBeenCalledWith(expect.objectContaining({ thread_ts: '100.000001',
        text: `Run 1 of 1 on example/strategy#7 failed (bash_sandbox_unavailable: ${step}, ${reason}). `
          + 'No further run starts until a new approval.' }));
    }
  } finally {
    proposals.close();
  }
});

const tracePath = (fire: string) => join(out(), `trace-${fire}.jsonl.gz`);
const traceText = (fire: string) => gunzipSync(readFileSync(tracePath(fire))).toString();

it('a model failure after two calls keeps both tools and links every request to the redacted trace', async () => {
  config.context_path = config.leads!.run!.brief_path;
  config.context_sha256 = config.leads!.run!.brief_sha256;
  vi.stubEnv('EXAMPLE_KEY', 'invented-key');
  config.bash!.env = { SAMPLE: 'SAMPLE_VALUE' };
  vi.stubEnv('SAMPLE_VALUE', 'sample-secret');
  vi.spyOn(bash, 'connect').mockImplementation(async (_config, _path, hide) => {
    hide!('minted-example');
    return bash.toolbox({ close: async () => {}, run: async () => ({
      exit: 0, truncated: false, timed_out: false, stdout: 'sample-secret minted-example invented-key', stderr: '',
    }) }, 5);
  });
  const headers: (string | null)[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/models')) return Response.json({ data: rows });
    headers.push(new Headers(init.headers).get('traceparent'));
    if (headers.length > 2) return new Response('private refusal', { status: 401 });
    return Response.json({ model: config.router.model, usage: { prompt_tokens: 12 },
      choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [
        { id: 'call-' + headers.length, type: 'function', function: { name: 'bash', arguments: '{"command":"read"}' } },
      ] } }] });
  });
  const { fire_id } = queue(config.leads!, fires, track, 0);
  expect(await leadRunCommand(config, 'config.json', fire_id)).toBe(false);
  const text = traceText(fire_id);
  expect(text).not.toMatch(/sample-secret|minted-example|invented-key|private refusal/);
  const spans = text.trim().split('\n').map((line) => JSON.parse(line).scopeSpans[0].spans[0]);
  const root = spans[0];
  expect(root.traceId).toBe(createHash('sha256').update('agens-lead:' + fire_id).digest('hex').slice(0, 32));
  expect(headers).toEqual(Array(3).fill(`00-${root.traceId}-${root.spanId}-01`));
  expect(root.attributes).toContainEqual({ key: 'agens.router_trace', value: { boolValue: true } });
  expect(root.attributes).toContainEqual({ key: 'error.type', value: { stringValue: 'model_setup' } });
  expect(spans.filter((span) => span.name === 'execute_tool')).toHaveLength(2);
  const chats = spans.filter((span) => span.name === 'chat');
  expect(chats).toHaveLength(2);
  expect(chats[1].attributes).toContainEqual({ key: 'gen_ai.usage.input_tokens', value: { intValue: '12' } });
  expect(text).not.toContain('gen_ai.usage.output_tokens');
  expect(JSON.stringify(chats[1])).toContain('*** *** ***');
});

it('an occupied trace name preserves the earlier file and the new plan and warns once', async () => {
  const { fire_id } = queue(config.leads!, fires, track, 0);
  writeFileSync(tracePath(fire_id), 'earlier');
  const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
  expect(await leadRun(config, fires, state, answer(plan()), sandbox(), fire_id)).toBe(true);
  expect(fires.get(fire_id)?.status).toBe('ended');
  expect(JSON.parse(readFileSync(join(out(), fire_id + '.json'), 'utf8')).actions).toEqual([create]);
  expect(readFileSync(tracePath(fire_id), 'utf8')).toBe('earlier');
  expect(warn).toHaveBeenCalledExactlyOnceWith({ event: 'lead_trace_failed', fire: fire_id, error: 'lead_trace_unwritten' });
});

it('each lead run reads the catalog and identifies its track on the model request', async () => {
  config.context_path = config.leads!.run!.brief_path;
  config.context_sha256 = config.leads!.run!.brief_sha256;
  vi.stubEnv('EXAMPLE_KEY', 'invented-key');
  vi.spyOn(bash, 'connect').mockResolvedValue(sandbox());
  const requests: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (!url.endsWith('/models')) expect(new Headers(init.headers).get('krepis-call-site')).toBe('lead ' + key);
    requests.push(new URL(url).pathname);
    return url.endsWith('/models') ? Response.json({ data: [{ id: 'example-model', mode: 'chat' }] })
      : Response.json({ model: 'example-model', choices: [{ message: { content: plan() } }] });
  });
  for (const now of [0, 1]) {
    const run = queue(config.leads!, fires, track, now);
    expect(await leadRunCommand(config, join(folder, 'config.json'), run.fire_id)).toBe(true);
  }
  expect(requests).toEqual(['/v1/models', '/v1/chat/completions', '/v1/models', '/v1/chat/completions']);
});

// The model list was read under its own 30 s bound before the run's deadline started, so a run could overrun it.
it('catalog_read_outside_deadline: the model list is read inside the run\'s deadline', async () => {
  config.context_path = config.leads!.run!.brief_path;
  config.context_sha256 = config.leads!.run!.brief_sha256;
  config.leads!.run!.timeout_s = 1;
  vi.stubEnv('EXAMPLE_KEY', 'invented-key');
  vi.spyOn(bash, 'connect').mockResolvedValue(sandbox());
  // A model list that never answers: only the run's deadline ends the read.
  vi.stubGlobal('fetch', (_url: string, init: RequestInit) => new Promise((_resolve, reject) => {
    init.signal!.addEventListener('abort', () => reject(init.signal!.reason), { once: true });
  }));
  const run = queue(config.leads!, fires, track, 0);
  const started = Date.now();
  expect(await leadRunCommand(config, join(folder, 'config.json'), run.fire_id)).toBe(false);
  expect(Date.now() - started).toBeLessThan(5_000);
  expect(fires.get(run.fire_id)).toMatchObject({ status: 'failed', error: 'deadline' });
});

it('a run for a fire that is not running, or not an api track\'s, is refused before any model call', async () => {
  const run = queue(config.leads!, fires, track, 0);
  fires.move(run.fire_id, ['running'], 'ended', { ended_at: 1 });
  const model = answer(plan());
  await expect(leadRun(config, fires, state, model, sandbox(), run.fire_id)).rejects.toThrow('unknown_fire');
  await expect(leadRun(config, fires, state, model, sandbox(), 'missing')).rejects.toThrow('unknown_fire');
  expect(model).not.toHaveBeenCalled();
});

it('an api run still going past its deadline and margin is called stopped and keeps its lease', async () => {
  const run = queue(config.leads!, fires, track, 0);
  const none = async () => { throw new Error('api runs read no comments'); };
  expect(await check(config.leads!, fires, none, async () => 0, (600 + 600) * 1000)).toBe(true);
  expect(await check(config.leads!, fires, none, async () => 0, (600 + 601) * 1000)).toBe(false);
  expect([fires.get(run.fire_id)!.status, fires.live().length]).toEqual(['silent', 1]);
});

it('a brief that is missing or changed fails the run closed and frees the track, before any model call', async () => {
  const run = queue(config.leads!, fires, track, 0);
  writeFileSync(config.leads!.run!.brief_path, 'changed');
  const model = answer(plan());
  expect(await leadRun(config, fires, state, model, sandbox(), run.fire_id)).toBe(false);
  expect(model).not.toHaveBeenCalled();
  const root = JSON.parse(traceText(run.fire_id)).scopeSpans[0].spans[0];
  expect(root.name).toBe('invoke_agent');
  expect(root.attributes).toContainEqual({ key: 'agens.router_trace', value: { boolValue: false } });
  expect([fires.get(run.fire_id)!.status, fires.live()]).toEqual(['failed', []]);
});

it('a run that finishes after the check called it stopped still settles and frees the track', async () => {
  const run = queue(config.leads!, fires, track, 0);
  const model = vi.fn(async () => {
    fires.move(run.fire_id, ['running'], 'silent', {});
    return { reply: plan(), served: 'example-served' };
  });
  expect(await leadRun(config, fires, state, model, sandbox(), run.fire_id)).toBe(true);
  expect([fires.get(run.fire_id)!.status, fires.live()]).toEqual(['ended', []]);
});

function leadConfig() {
  const github_app = { app_id_env: 'EXAMPLE_APP_ID', private_key_env: 'EXAMPLE_APP_KEY',
    owner: 'example-org', permissions: { issues: 'read' } };
  return { ...config, context_sha256: '0'.repeat(64), bash: { workdir: join(folder, 'work'), github_app } };
}

it('extra track repositories must be distinct, bounded and covered by approvals when configured', () => {
  const path = join(folder, 'config.json');
  const read = (repos: string[], allowed?: string[]) => {
    const approvals = allowed && { approvers: config.users, repos: allowed, outbox_path: folder, expire_minutes: 60 };
    writeFileSync(path, JSON.stringify({ ...leadConfig(), approvals, leads: { ...config.leads, tracks: [{ ...multi, repos }] } }));
    return loadConfig(path).leads!.tracks;
  };
  expect(read(multi.repos, [multi.repo, ...multi.repos])).toEqual([multi]);
  expect(() => read(multi.repos, [multi.repo])).toThrow();
  const ten = Array.from({ length: 10 }, (_, i) => `example/app${i}`);
  expect(read(ten)).toEqual([{ ...multi, repos: ten }]);
  for (const repos of [[], [multi.repo], ['bad'], [...multi.repos, ...multi.repos], [...ten, ...multi.repos]]) {
    expect(() => read(repos)).toThrow();
  }
});

it('lead settings require separate folders and refuse a legacy models list', () => {
  const path = join(folder, 'config.json');
  const base = leadConfig();
  for (const run of [{ workdir: join(folder, 'work', 'leads') }, { out_path: join(folder, 'work', 'out') },
    { models: ['example-flash'] }, { model: 'example-flash' }]) {
    writeFileSync(path, JSON.stringify({ ...base, leads: { ...config.leads, run: { ...config.leads!.run, ...run } } }));
    expect(() => loadConfig(path)).toThrow();
  }
  writeFileSync(path, JSON.stringify({ ...base, leads: config.leads }));
  expect(loadConfig(path).leads!.run!.workdir).toBe(join(folder, 'leads'));
});

it('a fire is run at most once: a second start is refused and settles nothing, and a failed setup frees the track', async () => {
  const run = queue(config.leads!, fires, track, 0);
  // The role file is missing, so setup fails after the fire was taken.
  await expect(leadRunCommand(config, join(folder, 'config.json'), run.fire_id)).rejects.toThrow();
  expect([fires.get(run.fire_id)!.status, fires.live()]).toEqual(['failed', []]);
  const next = queue(config.leads!, fires, track, 1);
  expect(fires.claimRun(next.fire_id, 2)).toBe(true);
  await expect(leadRunCommand(config, join(folder, 'config.json'), next.fire_id)).rejects.toThrow('lead_run_held');
  expect(fires.get(next.fire_id)!.status).toBe('running');
});


const key = 'example/strategy#7';
const set = { action: 'set', track: key, model: 'b', reason: 'Use b' };
const rows = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];

function conversation(catalog = new Catalog(async () => rows)) {
  state.claim({ event_id: 'Ev1', kind: 'dm' });
  const box = withLeadModels(sandbox(), config, state, catalog);
  const tool = box.tools('Ev1', 'UREADER').lead_model!;
  const call = async (input: unknown, abortSignal = new AbortController().signal) =>
    tool.execute!(input, { abortSignal } as never);
  return { box, call, tool };
}

function requests(failure?: 'limit' | 'empty' | 'setup', beforeAnswer?: () => void) {
  config.context_path = config.leads!.run!.brief_path;
  config.context_sha256 = config.leads!.run!.brief_sha256;
  vi.stubEnv('EXAMPLE_KEY', 'invented-key');
  vi.spyOn(bash, 'connect').mockResolvedValue({ ...sandbox(), max_steps: 5 });
  const asked: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/models')) return Response.json({ data: rows });
    const { model } = JSON.parse(String(init.body));
    asked.push(model);
    if (failure === 'setup') return new Response('wrong key', { status: 401 });
    if (failure === 'limit' && model === 'b') return new Response('limited', { status: 429 });
    beforeAnswer?.();
    return Response.json({ model, choices: [{ message: { content: failure === 'empty' ? ' ' : plan() } }] });
  });
  return asked;
}

it('one track’s model never moves another track off the agent’s pick at run start', async () => {
  config.model_picker = { choosers: ['UREADER'] };
  const other = { ...track, number: 8 };
  config.leads!.tracks.push(other);
  const { call } = conversation();
  const asked = requests();
  expect(await call({ ...set, model: 'c' })).toMatchObject({ source: 'set', model: 'c', set_by: 'UREADER', reason: set.reason });
  expect(await call({ action: 'show' })).toMatchObject({ tracks: [
    { track: key, source: 'set', model: 'c' }, { track: 'example/strategy#8', source: 'default', model: 'example-model' },
  ] });
  for (const target of [track, other]) {
    const run = queue(config.leads!, fires, target, 0);
    if (target === other) state.setPick('a', 'UREADER', 'then');
    expect(await leadRunCommand(config, 'config.json', run.fire_id)).toBe(true);
  }
  expect(asked).toEqual(['c', 'a']);
  expect(await call({ ...set, model: null })).toMatchObject({ source: 'default', model: 'a' });
  expect(state.leadModel(key)).toBeNull();
});

it('an old list asks only its first model even at its limit', async () => {
  const db = new DatabaseSync(config.state_path);
  try {
    db.prepare('INSERT INTO lead_models VALUES (?, ?, ?, ?, ?)').run(key, '["b","a"]', 'UREADER', 'then', '');
  } finally {
    db.close();
  }
  const asked = requests('limit');
  const run = queue(config.leads!, fires, track, 0);
  expect(await leadRunCommand(config, 'config.json', run.fire_id)).toBe(true);
  expect(fires.get(run.fire_id)).toMatchObject({ status: 'waiting', error: 'model_limit' });
  expect(traceText(run.fire_id)).toContain('model_limit');
  expect(asked).toEqual(['b']);
});

it('one lead and three jobs at the same limit report once across processes', async () => {
  const run = queue(config.leads!, fires, track, 0);
  const limited = async () => { throw new ModelError('model_limit', undefined, config.router.model, 1); };
  const info = vi.spyOn(log, 'info');
  expect(await leadRun(config, fires, state, limited, sandbox(), run.fire_id)).toBe(false);
  expect(info).toHaveBeenCalledWith(expect.objectContaining({ event: 'lead_run_settled', outcome: 'waiting', error: 'model_limit' }));
  expect(fires.live()).toEqual([]);
  const post = vi.fn(async () => '1.0');
  const postMessage = vi.fn(async () => ({ ts: '1.0' }));
  await keepNotices(config, { chat: { postMessage } })();
  for (const name of ['first', 'second', 'third']) {
    await job(config, state, limited, { members: async () => [config.bot_user], post },
      { name, channel: 'CEXAMPLE', runId: '1', prompt: 'report', timeout_s: 60 }, new AbortController().signal);
  }
  expect(postMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    channel: 'CEXAMPLE', text: `The lead ${key} waits: example-model is used up for now. It goes on by itself, you don't need to do anything.` }));
  expect(post).not.toHaveBeenCalled();
});

it('lead_model_unknown_refused', async () => {
  const read = vi.fn(async () => rows);
  const { call } = conversation(new Catalog(read));
  expect(await call({ ...set, model: 'missing' })).toEqual({ error: 'lead_model_unknown' });
  expect(state.leadModel(key)).toBeNull();
  await call(set);
  const saved = state.leadModel(key);
  expect(saved?.model).toBe(set.model);
  read.mockRejectedValueOnce(new Error('unavailable'));
  expect(await call({ ...set, model: 'a' })).toEqual({ error: 'lead_model_unknown' });
  expect(state.leadModel(key)).toEqual(saved);
});

it('a cancelled catalog refresh cannot set lead models, even if the read completes', async () => {
  const controller = new AbortController();
  const { call } = conversation(new Catalog(async () => {
    controller.abort();
    return rows;
  }));
  await expect(call(set, controller.signal)).rejects.toThrow();
  expect(state.leadModel(key)).toBeNull();
});

it('clear requires an explicit track and leaves every other setting alone', async () => {
  config.leads!.tracks.push({ ...track, number: 8 });
  const { call, tool } = conversation();
  await call(set);
  const other = 'example/strategy#8';
  await call({ ...set, track: other });
  expect((tool.inputSchema as import('zod').ZodObject).safeParse({ action: 'clear', trak: key }).success).toBe(false);
  expect((tool.inputSchema as z.ZodObject).safeParse({ action: 'set', track: key, models: ['a'] }).success).toBe(false);
  expect(await call({ action: 'set', track: key })).toEqual({ error: 'model_required' });
  expect(await call({ action: 'clear' })).toEqual({ error: 'track_required' });
  expect(await call({ ...set, action: 'clear' })).toEqual({ error: 'model_unexpected' });
  expect(state.leadModel(key)?.model).toBe(set.model);
  expect(await call({ action: 'clear', track: key })).toMatchObject({ source: 'default', model: 'example-model' });
  expect(state.leadModel(key)).toBeNull();
  expect(state.leadModel(other)?.model).toBe(set.model);
});

it('lead_model_not_from_job', () => {
  const { box } = conversation();
  for (const event_id of ['job:sample:1', 'lead:sample']) {
    state.claim({ event_id, kind: 'job' });
    expect(box.tools(event_id, 'UREADER').lead_model).toBeUndefined();
  }
  state.claim({ event_id: 'reminder:1', kind: 'dm' });
  expect(box.tools('reminder:1', 'UREADER').lead_model).toBeUndefined();
  expect(box.tools('Ev1', 'UOTHER').lead_model).toBeUndefined();
});

it.each([
  ['setup', 'model_setup', 'b is not set up correctly.'],
  ['empty', 'incomplete_router_response', 'b gave an empty or unusable answer.'],
] as const)('a lead losing its selected model on %s names it in the record and thread', async (failure, error, notice) => {
  const asked = requests(failure);
  await conversation().call(set);
  const proposals = new Proposals(config.state_path);
  try {
    const row = proposals.add('Ev-failed', JSON.stringify({ kind: 'lead_start', repo: track.repo, number: track.number }),
      { channel: 'C', thread: '1' }, 0, 60_000)!;
    proposals.setCard(row.id, '100.000001');
    proposals.decide(row.id, 'approved', 'UAPPROVER', 0);
    const run = queue(config.leads!, fires, track, 0, row.id);
    expect(await leadRunCommand(config, join(folder, 'config.json'), run.fire_id)).toBe(false);
    expect(asked).toEqual(['b']);
    const saved = fires.get(run.fire_id)!;
    expect(saved.served).toBeNull();
    expect(saved.error).toBe(error);
    expect(JSON.parse(saved.tried!)).toEqual([{ model: 'b', error, requests: 1, leadOverride: true }]);
    const posted = vi.fn(async () => ({ ts: '2' }));
    const client = { chat: { postMessage: posted, update: async () => ({ ok: true }) } };
    expect(await showAll(config, proposals, client, 1, fires)).toBe(true);
    expect(posted).toHaveBeenCalledWith(expect.objectContaining({ thread_ts: '100.000001',
      text: `Run 1 of 1 on ${key} failed. ${notice} Tell me which model the lead of #7 should use, or to use mine. No further run starts until a new approval.` }));
  } finally {
    proposals.close();
  }
});

it('damaged lead attempts cannot interrupt thread updates or supply a model name', () => {
  expect(lastAttempt('not JSON')).toBeUndefined();
  expect(lastAttempt('[{"model":"private","error":"model_limit","requests":1,"resetsAt":null}]')).toBeUndefined();
  const first = { model: 'a', error: 'model_down', requests: 1 };
  const last = { model: 'b', error: 'model_limit', requests: 1 };
  expect(lastAttempt(JSON.stringify([first, last]))).toEqual(last);
});

it('a fire settled by a person during a model call keeps the model audit and gets nothing to apply', async () => {
  await conversation().call(set);
  const run = queue(config.leads!, fires, track, 0);
  const endedAt = 1;
  const asked = requests(undefined, () => { settle(fires, run.fire_id, endedAt); });
  expect(await leadRunCommand(config, 'config.json', run.fire_id)).toBe(false);
  expect(asked).toEqual(['b']);
  expect(existsSync(join(out(), `${run.fire_id}.json`))).toBe(false);
  expect(fires.get(run.fire_id)).toMatchObject({ status: 'ended', ended_at: endedAt, error: null,
    served: 'b', tried: '[]' });
});

it.each([
  'secret not JSON', 'null', '{}', '"a"', '[]', '["a",null]', '["a",42]', '["  "]', '[" a "]',
])('a corrupt stored lead chain (%s) fails the fire without serving or displaying the default', async (models) => {
  const asked = requests();
  const db = new DatabaseSync(config.state_path);
  try {
    db.prepare('INSERT INTO lead_models VALUES (?, ?, ?, ?, ?)').run(key, models, 'UREADER', 'then', '');
    const run = queue(config.leads!, fires, track, 0);
    const failed: unknown = await leadRunCommand(config, 'config.json', run.fire_id).catch((error: unknown) => error);
    expect(failed).toMatchObject({ message: 'lead_models_invalid' });
    expect(failed).not.toHaveProperty('cause');
    expect(String(failed)).not.toContain(models);
    expect(fires.get(run.fire_id)).toMatchObject({ status: 'failed', error: 'lead_models_invalid', served: null });
    expect(asked).toEqual([]);
    expect(existsSync(join(out(), `${run.fire_id}.json`))).toBe(false);
    expect(() => homeView(config, state, new Catalog(async () => rows))).toThrow('lead_models_invalid');
    expect(db.prepare('SELECT models FROM lead_models WHERE track = ?').get(key)?.models).toBe(models);
  } finally {
    db.close();
  }
});

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SandboxManager } from '@anthropic-ai/sandbox-runtime';
import { showAll } from '../src/act.js';
import * as bash from '../src/bash.js';
import type { Toolbox } from '../src/bash.js';
import { loadConfig } from '../src/config.js';
import type { Config } from '../src/config.js';
import { check, Fires, notices, queue } from '../src/lead.js';
import { leadRun, leadRunCommand, REPLY_REPAIRS, withSubmitPlan } from '../src/lead-run.js';
import { Proposals } from '../src/proposal.js';
import { State } from '../src/state.js';

let folder: string;
let config: Config;
let state: State;
let fires: Fires;
const track = { runner: 'api' as const, repo: 'example/strategy', number: 7 };
const create = { kind: 'create_issue', title: 'Fix the example', body: 'Closes #12', labels: ['bug'] };
const plan = (actions: unknown[] = [create], fields: Record<string, unknown> = {}) =>
  JSON.stringify({ actions, stopped: 'Done after one item.', ...fields });
const answer = (text: string) => vi.fn(async () => ({ reply: text, served: 'example-served' }));
const sandbox = () => {
  const exec = vi.fn(async () => ({ exit: 0, stdout: '', stderr: '' }));
  return { exec, tools: () => ({}), max_steps: 1, close: async () => {},
    failures: () => ({ failed: 0, window_s: 0, last: '' }) } as unknown as Toolbox & { exec: typeof exec };
};
const out = () => config.leads!.run!.out_path;

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'agens-lead-run-'));
  const brief = 'Plan the next issue changes for your track, then reply with the JSON plan.';
  writeFileSync(join(folder, 'brief.md'), brief);
  mkdirSync(join(folder, 'work'));
  config = {
    workspace: 'TEXAMPLE', app: 'AEXAMPLE', bot_user: 'UBOT', users: ['UREADER'], channels: ['CEXAMPLE'],
    state_path: join(folder, 'state.db'), context_path: join(folder, 'role.md'), context_sha256: '',
    router: { base_url: 'https://router.example/v1', key_env: 'EXAMPLE_KEY', models: ['example-model'] },
    bash: { workdir: join(folder, 'work') } as Config['bash'],
    leads: { tracks: [track], authors: ['lead-bot'], silent_minutes: 60, max_live: 1,
      run: { brief_path: join(folder, 'brief.md'), brief_sha256: createHash('sha256').update(brief).digest('hex'),
        timeout_s: 600, out_path: join(folder, 'out'), workdir: join(folder, 'leads'), model: 'example-flash', max_steps: 50 } },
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

it.each([
  ['Needs an operator decision on private details.', 12],
  ['needs_decision #13: private details', 13],
] as const)('an api decision notice keeps the item and code for %s', async (stopped, item) => {
  const run = queue(config.leads!, fires, track, 0);
  const model = answer(plan([{ kind: 'comment', number: 12, body: 'Waiting.' }], { stopped }));
  expect(await leadRun(config, fires, state, model, sandbox(), run.fire_id)).toBe(true);
  const post = vi.fn(async () => {});
  await notices(config.leads!, fires, post);
  expect(post).toHaveBeenCalledExactlyOnceWith(
    `Track example/strategy#7 stopped on item #${item} (needs_decision). https://github.com/example/strategy/issues/7`);
});

it('a run writes only its plan for the host, copies no planted bundle, runs no git command, then ends its fire', async () => {
  const run = queue(config.leads!, fires, track, 0);
  writeFileSync(join(config.bash!.workdir, `${run.fire_id}.bundle`), 'not a bundle');
  const box = sandbox();
  const actions = [
    create,
    { kind: 'edit_issue', number: 12, body: 'Updated body', labels_add: ['ready'], labels_remove: ['bug'] },
    { kind: 'comment', number: 12, body: 'Looks good.' },
    { kind: 'blocked_by', number: 12, by: 13 },
  ];
  expect(await leadRun(config, fires, state, answer('```json\n' + plan(actions) + '\n```'), box, run.fire_id)).toBe(true);
  expect(box.exec).not.toHaveBeenCalled();
  expect(existsSync(join(out(), `${run.fire_id}.bundle`))).toBe(false);
  expect(JSON.parse(readFileSync(join(out(), `${run.fire_id}.json`), 'utf8'))).toMatchObject(
    { fire: run.fire_id, track: 'example/strategy#7', actions, stopped: 'Done after one item.' });
  expect(fires.get(run.fire_id)!.status).toBe('ended');
});

it('a run whose reply is not a valid plan for its track, or names another repository, hands the host nothing and fails its fire', async () => {
  const cases: [string, string][] = [
    ['an action on another repository', plan([{ ...create, repo: 'example/other' }])],
    ['a plan naming another repository', plan([create], { repo: 'example/other' })],
    ['an unknown action', plan([{ kind: 'delete_issue', number: 12 }])],
    ['more than 20 actions', plan(Array.from({ length: 21 }, () => ({ kind: 'comment', number: 12, body: 'Hi' })))],
    ['a reply that is not the plan', 'I could not finish.'],
    ['a plan with extra fields', plan([create], { extra: true })],
    ['an action with extra fields', plan([{ ...create, extra: true }])],
  ];
  for (const [name, text] of cases) {
    const run = queue(config.leads!, fires, track, 0);
    const box = sandbox();
    expect(await leadRun(config, fires, state, answer(text), box, run.fire_id), name).toBe(false);
    expect(box.exec, name).not.toHaveBeenCalled();
    expect(existsSync(join(out(), `${run.fire_id}.json`)), name).toBe(false);
    expect([fires.get(run.fire_id)!.status, fires.get(run.fire_id)!.error], name).toEqual(['failed', 'lead_reply_invalid']);
  }
});

it('invalid_reply_is_repaired: a reply the schema refuses goes back to the model with its paths, and the corrected plan is written', async () => {
  const run = queue(config.leads!, fires, track, 0);
  const replies = [JSON.stringify({ actions: [{ create_issue: { title: 'Fix', body: 'b', labels: [] } }], stopped: 'Done.' }),
    'Here is the corrected plan:\n' + plan()];
  const ask = vi.fn<(turns: readonly { role: string; content: string }[]) => Promise<{ reply: string; served: string }>>(
    async () => ({ reply: replies.shift()!, served: 'example-served' }));
  expect(await leadRun(config, fires, state, ask as never, sandbox(), run.fire_id)).toBe(true);
  expect(ask).toHaveBeenCalledTimes(2);
  const turns = ask.mock.calls[1]![0];
  expect(turns.map((turn) => turn.role)).toEqual(['user', 'assistant', 'user']);
  expect(turns[2]!.content).toContain('actions.0');
  expect(turns[2]!.content).not.toContain('create_issue: {');
  expect(JSON.parse(readFileSync(join(out(), `${run.fire_id}.json`), 'utf8'))).toMatchObject({ actions: [create] });
});

it('submit_plan_refuses_invalid_plan: the tool answers an invalid plan with its paths and keeps only a valid one', async () => {
  const submitted: { text?: string } = {};
  const tools = withSubmitPlan(sandbox(), 'example/strategy', submitted).tools('lead:x');
  const call = (input: unknown) => (tools.submit_plan!.execute as (i: unknown, o: unknown) => Promise<unknown>)(input, {});
  expect(await call({ actions: [{ ...create, repo: 'example/other' }], stopped: 'x' }))
    .toEqual({ recorded: false, problems: ['repo: other_repo'] });
  expect(submitted.text).toBeUndefined();
  expect(await call({ actions: [create], stopped: 'Done.' })).toEqual({ recorded: true, next: 'Stop now.' });
  expect(JSON.parse(submitted.text!)).toEqual({ actions: [create], stopped: 'Done.' });
});

it('submitted_plan_wins_over_reply_text: a plan handed to submit_plan is written even when the reply is prose', async () => {
  const run = queue(config.leads!, fires, track, 0);
  const submitted = { text: plan() };
  const ask = answer('All done, plan submitted.');
  expect(await leadRun(config, fires, state, ask, sandbox(), run.fire_id, submitted)).toBe(true);
  expect(ask).toHaveBeenCalledTimes(1);
  expect(JSON.parse(readFileSync(join(out(), `${run.fire_id}.json`), 'utf8'))).toMatchObject({ actions: [create] });
});

it('reply_repairs_are_capped: a model that never replies with a plan fails the run after REPLY_REPAIRS repairs', async () => {
  const run = queue(config.leads!, fires, track, 0);
  const ask = answer('I could not finish.');
  expect(await leadRun(config, fires, state, ask, sandbox(), run.fire_id)).toBe(false);
  expect(ask).toHaveBeenCalledTimes(1 + REPLY_REPAIRS);
  expect(fires.get(run.fire_id)!.error).toBe('lead_reply_invalid');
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

it('each lead run reads the model catalog before it asks its configured model', async () => {
  config.context_path = config.leads!.run!.brief_path;
  config.context_sha256 = config.leads!.run!.brief_sha256;
  vi.stubEnv('EXAMPLE_KEY', 'invented-key');
  vi.spyOn(bash, 'connect').mockResolvedValue(sandbox());
  const requests: string[] = [];
  vi.stubGlobal('fetch', async (url: string) => {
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
  expect([fires.get(run.fire_id)!.status, fires.live()]).toEqual(['failed', []]);
});

it('a fire settled by a person while the model worked gets nothing to apply', async () => {
  const run = queue(config.leads!, fires, track, 0);
  const model = vi.fn(async () => {
    fires.move(run.fire_id, ['running'], 'ended', { ended_at: 1 });
    return { reply: plan(), served: 'example-served' };
  });
  expect(await leadRun(config, fires, state, model, sandbox(), run.fire_id)).toBe(false);
  expect(existsSync(join(out(), `${run.fire_id}.json`))).toBe(false);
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

it('a lead run folder or result folder inside the teammate\'s sandbox folder is refused', () => {
  const path = join(folder, 'config.json');
  const base = { ...config, context_sha256: '0'.repeat(64) };
  const bash = { workdir: join(folder, 'work'), github_app: { app_id_env: 'EXAMPLE_APP_ID', private_key_env: 'EXAMPLE_APP_KEY',
    owner: 'example-org', permissions: { issues: 'read' } } };
  for (const run of [{ workdir: join(folder, 'work', 'leads') }, { out_path: join(folder, 'work', 'out') }]) {
    writeFileSync(path, JSON.stringify({ ...base, bash, leads: { ...config.leads, run: { ...config.leads!.run, ...run } } }));
    expect(() => loadConfig(path)).toThrow();
  }
  writeFileSync(path, JSON.stringify({ ...base, bash, leads: config.leads }));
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

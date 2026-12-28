import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SandboxManager } from '@anthropic-ai/sandbox-runtime';
import { showAll } from '../src/act.js';
import type { Toolbox } from '../src/bash.js';
import { loadConfig } from '../src/config.js';
import type { Config } from '../src/config.js';
import { check, Fires, notices, queue } from '../src/lead.js';
import { CLONE, leadRun, leadRunCommand, MAX_BUNDLE } from '../src/lead-run.js';
import { Proposals } from '../src/proposal.js';
import { State } from '../src/state.js';

let folder: string;
let config: Config;
let state: State;
let fires: Fires;
const track = { runner: 'api' as const, repo: 'example/strategy', number: 7 };
const reply = (fields: Record<string, unknown> = {}) => JSON.stringify({ item: 12, branch: 'deepseek/lead-7/12',
  title: 'Fix the example', body: 'Closes #12', stopped: 'Done after one item.', ...fields });
const answer = (text: string) => vi.fn(async () => ({ reply: text, served: 'example-served' }));
// A sandbox whose bundle command leaves `write(path)` behind in the working directory.
const sandbox = (write: (path: string) => void, exit = 0, count = { exit: 0, stdout: '1\n' }) => {
  const exec = vi.fn(async (command: string) => {
    if (command.includes(' rev-list --count ')) return { ...count, stderr: '' };
    write(join(config.bash!.workdir, `${fires.live()[0]!.fire_id}.bundle`));
    return { exit, stdout: '', stderr: '' };
  });
  return { exec, tools: () => ({}), max_steps: 1, close: async () => {},
    failures: () => ({ failed: 0, window_s: 0, last: '' }) } as unknown as Toolbox & { exec: typeof exec };
};
const out = () => config.leads!.run!.out_path;
const BUNDLE = `# v2 git bundle\n${'a'.repeat(40)} refs/heads/deepseek/lead-7/12\n\nPACK`;

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'agens-lead-run-'));
  const brief = 'Work one item of your track, then reply with the JSON result.';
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

it('an api decision notice keeps the item and code without copying the explanation', async () => {
  const run = queue(config.leads!, fires, track, 0);
  const box = sandbox((path) => writeFileSync(path, BUNDLE));
  const model = answer(reply({ stopped: 'Needs an operator decision on private details.' }));
  expect(await leadRun(config, fires, state, model, box, run.fire_id)).toBe(true);
  const post = vi.fn(async () => {});
  await notices(config.leads!, fires, post);
  expect(post).toHaveBeenCalledExactlyOnceWith(
    'Track example/strategy#7 stopped on item #12 (needs_decision). https://github.com/example/strategy/issues/7');
});

it('a run writes its branch bundle and result for the host, then ends its fire', async () => {
  const run = queue(config.leads!, fires, track, 0);
  const box = sandbox((path) => writeFileSync(path, BUNDLE));
  expect(await leadRun(config, fires, state, answer('```json\n' + reply() + '\n```'), box, run.fire_id)).toBe(true);
  expect(box.exec.mock.calls[1]![0]).toBe(`git -C ${CLONE} bundle create ../${run.fire_id}.bundle `
    + 'origin/main..deepseek/lead-7/12');
  expect(readFileSync(join(out(), `${run.fire_id}.bundle`), 'utf8')).toBe(BUNDLE);
  expect(JSON.parse(readFileSync(join(out(), `${run.fire_id}.json`), 'utf8'))).toMatchObject(
    { fire: run.fire_id, track: 'example/strategy#7', item: 12, branch: 'deepseek/lead-7/12' });
  expect(fires.get(run.fire_id)!.status).toBe('ended');
});

it.each([
  ['a branch of another track', reply({ branch: 'deepseek/lead-8/12' }), 'lead_branch_refused'],
  ['a branch outside the lead prefix', reply({ branch: 'main' }), 'lead_branch_refused'],
  ['a reply that is not the result', 'I could not finish.', 'lead_reply_invalid'],
  ['a result with extra fields', reply({ repo: 'example/other' }), 'lead_reply_invalid'],
])('a run whose reply names %s hands the host nothing and fails its fire', async (_, text, code) => {
  const run = queue(config.leads!, fires, track, 0);
  const box = sandbox((path) => writeFileSync(path, BUNDLE));
  expect(await leadRun(config, fires, state, answer(text), box, run.fire_id)).toBe(false);
  expect(box.exec).not.toHaveBeenCalled();
  expect(existsSync(join(out(), `${run.fire_id}.json`))).toBe(false);
  expect([fires.get(run.fire_id)!.status, fires.get(run.fire_id)!.error]).toEqual(['failed', code]);
});

it.each([
  ['a link the model left in place of the bundle', (path: string) => symlinkSync(join(folder, 'brief.md'), path),
    'lead_bundle_failed', 0],
  ['a bundle over the size limit', (path: string) => writeFileSync(path, Buffer.alloc(MAX_BUNDLE + 1)),
    'lead_bundle_refused', 0],
  ['a file planted in place of the bundle', (path: string) => writeFileSync(path, 'not a bundle'), 'lead_bundle_refused', 0],
  ['a bundle carrying another ref', (path: string) => writeFileSync(path,
    BUNDLE.replace('\n\n', `\n${'b'.repeat(40)} refs/heads/main\n\n`)), 'lead_bundle_refused', 0],
  ['a bundle whose only ref is another branch', (path: string) => writeFileSync(path,
    BUNDLE.replace('refs/heads/deepseek/lead-7/12', 'refs/heads/main')), 'lead_bundle_refused', 0],
  ['a bundle beside a failed git bundle command', (path: string) => writeFileSync(path, BUNDLE),
    'lead_bundle_failed', 1],
])('%s is never copied out', async (_, write, code, exit) => {
  const run = queue(config.leads!, fires, track, 0);
  expect(await leadRun(config, fires, state, answer(reply()), sandbox(write, exit), run.fire_id)).toBe(false);
  expect(existsSync(join(out(), `${run.fire_id}.bundle`))).toBe(false);
  expect(fires.get(run.fire_id)!.error).toBe(code);
});

it.each([
  ['names a branch the model never made', { exit: 128, stdout: '' }, 'lead_branch_missing'],
  ['names a branch with no commit since main', { exit: 0, stdout: '0\n' }, 'lead_no_commit'],
])('a run whose reply %s fails with its own code and bundles nothing', async (_, count, code) => {
  const run = queue(config.leads!, fires, track, 0);
  const box = sandbox((path) => writeFileSync(path, BUNDLE), 0, count);
  expect(await leadRun(config, fires, state, answer(reply()), box, run.fire_id)).toBe(false);
  expect(box.exec).toHaveBeenCalledTimes(1);
  expect(fires.get(run.fire_id)!.error).toBe(code);
});

it.each([
  ['dependencies', 'socat_missing'],
  ['initialize', 'other'],
  ['probe', 'nested_userns_refused'],
  ['proxy', 'proxy_unreachable'],
])('a sandbox failure at %s reaches the fire and its card thread', async (step, reason) => {
  for (const name of ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy']) vi.stubEnv(name, undefined);
  config.context_path = config.leads!.run!.brief_path;
  config.context_sha256 = config.leads!.run!.brief_sha256;
  Object.assign(config.bash!, { allow_hosts: ['example.com'], read_paths: [], env: {}, timeout_s: 3, memory_mb: 256 });
  vi.spyOn(SandboxManager, 'checkDependencies').mockReturnValue({
    errors: step === 'dependencies' ? ['socat not installed'] : [], warnings: [],
  });
  const initialize = vi.spyOn(SandboxManager, 'initialize').mockResolvedValue();
  if (step === 'initialize') initialize.mockRejectedValue(new Error(`unexpected failure at ${folder}`));
  vi.spyOn(SandboxManager, 'updateConfig').mockImplementation(() => {});
  // A failed namespace probe, or a successful probe followed by a proxy check with no 403 response.
  vi.spyOn(SandboxManager, 'wrapWithSandboxArgv').mockResolvedValue({ env: {},
    argv: step === 'probe' ? ['/bin/sh', '-c', 'echo nested userns >&2; exit 1'] : ['/bin/true'] });

  const proposals = new Proposals(config.state_path);
  try {
    const row = proposals.add('Ev-1', JSON.stringify({ kind: 'lead_start', repo: track.repo, number: track.number }),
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
  } finally {
    proposals.close();
  }
});

it('a run for a fire that is not running, or not an api track\'s, is refused before any model call', async () => {
  const run = queue(config.leads!, fires, track, 0);
  fires.move(run.fire_id, ['running'], 'ended', { ended_at: 1 });
  const model = answer(reply());
  await expect(leadRun(config, fires, state, model, sandbox(() => {}), run.fire_id)).rejects.toThrow('unknown_fire');
  await expect(leadRun(config, fires, state, model, sandbox(() => {}), 'missing')).rejects.toThrow('unknown_fire');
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
  const model = answer(reply());
  expect(await leadRun(config, fires, state, model, sandbox(() => {}), run.fire_id)).toBe(false);
  expect(model).not.toHaveBeenCalled();
  expect([fires.get(run.fire_id)!.status, fires.live()]).toEqual(['failed', []]);
});

it('a fire settled by a person while the model worked gets nothing to push', async () => {
  const run = queue(config.leads!, fires, track, 0);
  const box = sandbox((path) => { writeFileSync(path, BUNDLE); fires.move(run.fire_id, ['running'], 'ended', { ended_at: 1 }); });
  expect(await leadRun(config, fires, state, answer(reply()), box, run.fire_id)).toBe(false);
  expect(existsSync(join(out(), `${run.fire_id}.bundle`)) || existsSync(join(out(), `${run.fire_id}.json`))).toBe(false);
});

it('a run that finishes after the check called it stopped still settles and frees the track', async () => {
  const run = queue(config.leads!, fires, track, 0);
  const box = sandbox((path) => { writeFileSync(path, BUNDLE); fires.move(run.fire_id, ['running'], 'silent', {}); });
  expect(await leadRun(config, fires, state, answer(reply()), box, run.fire_id)).toBe(true);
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

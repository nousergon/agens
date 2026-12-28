import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { toolbox } from '../src/bash.js';
import type { Toolbox } from '../src/bash.js';
import type { Config } from '../src/config.js';
import { homeView } from '../src/home.js';
import { Fires, queue } from '../src/lead.js';
import { leadModelTool } from '../src/lead-model.js';
import { leadRun } from '../src/lead-run.js';
import { Catalog, router } from '../src/router.js';
import type { Router } from '../src/router.js';
import { log, run } from '../src/runtime.js';
import { State } from '../src/state.js';

let folder: string;
let config: Config;
let state: State;
let fires: Fires;
const track = { runner: 'api' as const, repo: 'example/strategy', number: 7 };
const key = 'example/strategy#7';
const create = { kind: 'create_issue', title: 'Fix the example', body: 'Closes #12', labels: ['bug'] };
const plan = JSON.stringify({ actions: [create], stopped: 'Done after one item.' });
const sandbox = () => ({ exec: vi.fn(), tools: () => ({}), max_steps: 1, close: async () => {},
  failures: () => ({ failed: 0, window_s: 0, last: '' }) }) as unknown as Toolbox;

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'agens-lead-model-'));
  const brief = 'Plan the next issue changes for your track, then reply with the JSON plan.';
  writeFileSync(join(folder, 'brief.md'), brief);
  mkdirSync(join(folder, 'work'));
  config = {
    workspace: 'TEXAMPLE', app: 'AEXAMPLE', bot_user: 'UBOT', users: ['UREADER'], channels: ['CEXAMPLE'],
    state_path: join(folder, 'state.db'), context_path: join(folder, 'role.md'), context_sha256: '',
    router: { base_url: 'https://router.example/v1', key_env: 'EXAMPLE_KEY',
      models: ['example-default-a', 'example-default-b'] },
    bash: { workdir: join(folder, 'work') } as Config['bash'],
    leads: { tracks: [track], authors: ['lead-bot'], silent_minutes: 60, max_live: 1,
      run: { brief_path: join(folder, 'brief.md'), brief_sha256: createHash('sha256').update(brief).digest('hex'),
        timeout_s: 600, out_path: join(folder, 'out'), workdir: join(folder, 'leads'),
        models: ['example-default-a', 'example-default-b'], max_steps: 50 } },
  };
  state = new State(config);
  fires = new Fires(config.state_path);
  vi.stubEnv('EXAMPLE_KEY', 'test-key');
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  fires.close();
  state.close();
  rmSync(folder, { recursive: true, force: true });
});

function catalogOf(ids: string[]) {
  return new Catalog(async () => ids.map((id) => ({ id })));
}

function call(toolset: ReturnType<typeof leadModelTool>, input: Record<string, unknown>) {
  const execute = toolset.lead_model!.execute as unknown as (args: unknown, options: unknown) => Promise<unknown>;
  return execute(input, { toolCallId: 'example', messages: [] });
}

it('lead_model_set_reaches_next_run', async () => {
  const catalog = catalogOf(['example-primary', 'example-second']);
  await catalog.refresh(new AbortController().signal);
  const info = vi.spyOn(log, 'info').mockImplementation(() => log);
  const set = await call(leadModelTool('UREADER', { state, config, catalog }), {
    action: 'set', track: key, models: ['example-second', 'example-primary'], reason: 'Use the faster example first.',
  });
  expect(set).toMatchObject({ track: key, models: ['example-second', 'example-primary'], source: 'set', ok: true });
  expect(info).toHaveBeenCalledWith(expect.objectContaining({ event: 'lead_model_set', track: key,
    models: ['example-second', 'example-primary'] }));
  const fire = queue(config.leads!, fires, track, 0);
  const model = vi.fn(async (_turns, _signal, _id, context) => {
    expect(context).toMatchObject({ chain: ['example-second', 'example-primary'] });
    return { reply: plan, served: 'example-second' };
  });
  expect(await leadRun(config, fires, state, model as unknown as Router, sandbox(), fire.fire_id)).toBe(true);
  expect(model).toHaveBeenCalledOnce();
  expect(state.result(`lead:${fire.fire_id}`)).toMatchObject({ served: 'example-second', status: 'delivered' });
});

it('lead_model_unknown_refused', async () => {
  const catalog = catalogOf(['example-primary']);
  await catalog.refresh(new AbortController().signal);
  const warn = vi.spyOn(log, 'warn').mockImplementation(() => log);
  const result = await call(leadModelTool('UREADER', { state, config, catalog }), {
    action: 'set', track: key, models: ['example-primary', 'example-unknown'], reason: 'Try an unknown model.',
  });
  expect(result).toEqual({ error: 'lead_model_unknown' });
  expect(state.getLeadModels(key)).toBeNull();
  expect(warn).toHaveBeenCalledWith(expect.objectContaining({ event: 'lead_model_refused', error: 'lead_model_unknown' }));
});

it('lead_model_not_from_job', async () => {
  expect(toolbox({ run: vi.fn(), close: async () => {} }, 5).tools('example-event').lead_model).toBeUndefined();
  const seen: unknown[][] = [];
  const answer = vi.fn(async (...args: unknown[]) => {
    seen.push(args);
    return { reply: plan, served: 'example-default-a' };
  }) as unknown as Router;
  const outcome = await run(state, answer, {
    record: { event_id: 'job:example:1', kind: 'job' },
    fields: { job: 'example', run_id: '1' },
    started: 'job_started',
    finished: 'job_finished',
    prepare: async () => [{ role: 'user', content: 'Example prompt.' }],
    refusal: 'job_prompt_unreadable',
    deliver: async () => {},
    notify: false,
  }, new AbortController().signal);
  expect(outcome.status).toBe('delivered');
  expect(seen[0]).toHaveLength(3);
  const fire = queue(config.leads!, fires, track, 1);
  const lead = vi.fn(async (...args: unknown[]) => {
    seen.push(args);
    return { reply: plan, served: 'example-default-a' };
  }) as unknown as Router;
  expect(await leadRun(config, fires, state, lead, sandbox(), fire.fire_id)).toBe(true);
  const context = seen.at(-1)![3] as { user?: string; chain?: string[] };
  expect(context).toEqual({ chain: ['example-default-a', 'example-default-b'] });
  expect(context.user).toBeUndefined();
});

it('lead_run_falls_back', async () => {
  const requests: string[] = [];
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { model: string };
    requests.push(body.model);
    if (body.model === 'example-default-a') {
      return Response.json({ error: { type: 'rate_limit_error', message: 'slow down' } }, { status: 429 });
    }
    return Response.json({ model: body.model, choices: [{ message: { content: plan } }] });
  });
  const role = 'Example role';
  const answer = router(config, role, () => null, () => null, sandbox());
  const fire = queue(config.leads!, fires, track, 2);
  const info = vi.spyOn(log, 'info').mockImplementation(() => log);
  expect(await leadRun(config, fires, state, answer, sandbox(), fire.fire_id)).toBe(true);
  expect(requests).toEqual(['example-default-a', 'example-default-b']);
  expect(state.result(`lead:${fire.fire_id}`)).toMatchObject({
    served: 'example-default-b',
    skipped: [{ model: 'example-default-a', reason: 'model_limit' }],
  });
  expect(info).toHaveBeenCalledWith(expect.objectContaining({ event: 'lead_run_finished',
    served: 'example-default-b', skipped: [{ model: 'example-default-a', reason: 'model_limit' }] }));
});

it('show and clear report the chain and return to the default', async () => {
  const catalog = catalogOf(['example-primary', 'example-second']);
  await catalog.refresh(new AbortController().signal);
  const tools = leadModelTool('UREADER', { state, config, catalog });
  const info = vi.spyOn(log, 'info').mockImplementation(() => log);
  expect(await call(tools, { action: 'show' })).toEqual({ tracks: [
    { track: key, models: ['example-default-a', 'example-default-b'], source: 'default' }] });
  await call(tools, { action: 'set', track: key, models: ['example-primary'] });
  expect(await call(tools, { action: 'show', track: key })).toMatchObject({ models: ['example-primary'], source: 'set' });
  expect(await call(tools, { action: 'clear', track: key })).toMatchObject({
    models: ['example-default-a', 'example-default-b'], source: 'default', cleared: true });
  expect(state.getLeadModels(key)).toBeNull();
  expect(info).toHaveBeenCalledWith({ event: 'lead_model_cleared', track: key, cleared: true });
});

it('refuses routine tracks, unlisted users and logs no model-supplied reason or track', async () => {
  const routine = { runner: 'routine' as const, repo: 'example/strategy', number: 8,
    fire_url: 'https://api.example/fire', token_file: join(folder, 'routine') };
  config = { ...config, leads: { ...config.leads!, tracks: [track, routine] } };
  const catalog = catalogOf(['example-primary']);
  await catalog.refresh(new AbortController().signal);
  const warn = vi.spyOn(log, 'warn').mockImplementation(() => log);
  const info = vi.spyOn(log, 'info').mockImplementation(() => log);
  expect(await call(leadModelTool('UREADER', { state, config, catalog }), {
    action: 'show', track: 'example/strategy#8' })).toEqual({ error: 'track_not_listed' });
  expect(await call(leadModelTool('UOTHER', { state, config, catalog }), {
    action: 'set', track: key, models: ['example-primary'] })).toEqual({ error: 'lead_model_refused' });
  expect(await call(leadModelTool('UREADER', { state, config, catalog }), {
    action: 'set', track: 'private track name', models: ['example-primary'], reason: 'secret reason text' }))
    .toEqual({ error: 'track_not_listed' });
  expect(await call(leadModelTool('UREADER', { state, config, catalog }), {
    action: 'set', track: key, models: ['example-primary'], reason: 'private planning reason' })).toMatchObject({ ok: true });
  expect(JSON.stringify(warn.mock.calls)).not.toMatch(/private track name|secret reason text/);
  expect(JSON.stringify(info.mock.calls)).not.toContain('private planning reason');
  expect(state.getLeadModels(key)).toMatchObject({ reason: 'private planning reason' });
});

it('validates against every listed model, refreshes each set, and keeps Home sections and blocks within Slack limits', async () => {
  let listed = ['example-000'];
  const modes = vi.fn(async () => listed.map((id) => ({ id })));
  const named = vi.fn(async () => listed.filter((id) => !id.startsWith('undescribed')).map((id) => ({ id, description: 'v1' })));
  const catalog = new Catalog(modes, named);
  config = { ...config, model_picker: { choosers: ['UREADER'] } };
  const tools = leadModelTool('UREADER', { state, config, catalog });
  expect(await call(tools, { action: 'set', track: key, models: ['example-000'] })).toMatchObject({ ok: true });
  listed = ['undescribed-1', 'example-000'];
  expect(await call(tools, { action: 'set', track: key, models: ['undescribed-1'] })).toMatchObject({ ok: true });
  expect(modes).toHaveBeenCalledTimes(2);
  const tracks = Array.from({ length: 8 }, (_, index) => ({
    runner: 'api' as const, repo: 'example/strategy', number: index + 1 }));
  const models = Array.from({ length: 20 }, (_, index) => `example-model-${String(index).padStart(2, '0')}-${'m'.repeat(40)}`);
  config = { ...config, leads: { ...config.leads!, tracks, run: { ...config.leads!.run!, models } } };
  const view = homeView(config, state, catalog, 'UREADER');
  expect(view.blocks.length).toBeLessThanOrEqual(50);
  for (const block of view.blocks as Array<{ type: string; text?: { text?: string };
    elements?: Array<{ text?: string }> }>) {
    if (block.type === 'section') expect(block.text?.text!.length).toBeLessThanOrEqual(3000);
    if (block.type === 'context') expect(block.elements?.[0]?.text!.length).toBeLessThanOrEqual(3000);
  }
  expect(JSON.stringify(view)).toContain('Lead example/strategy#1');
  const hidden = homeView(config, state, catalog, 'UOTHER');
  expect(JSON.stringify(hidden)).not.toContain('Lead example/strategy#1');
});

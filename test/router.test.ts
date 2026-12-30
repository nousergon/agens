import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { APICallError, RetryError, tool } from 'ai';
import { z } from 'zod';
import type { Toolbox } from '../src/bash.js';
import { loadConfig } from '../src/config.js';
import { classify, ModelError } from '../src/errors.js';
import type { Attempt } from '../src/errors.js';
import { Catalog, catalog } from '../src/catalog.js';
import { job } from '../src/job.js';
import { evaluate } from '../src/eval.js';
import { pickFor, router } from '../src/router.js';
import { log, NOTICES, Runtime } from '../src/runtime.js';
import { State } from '../src/state.js';

let dir: string;
const hello = (signal = new AbortController().signal) => [[{ role: 'user', content: 'Hello' }], signal, ['reply', '1.000']] as const;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'agens-router-'));
  vi.stubEnv('EXAMPLE_KEY', 'test-key');
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

function configFile(models: string[], picker?: { choosers: string[] }) {
  const path = join(dir, 'config.json');
  writeFileSync(path, JSON.stringify({
    workspace: 'TEXAMPLE', app: 'AEXAMPLE', bot_user: 'UBOT', users: ['UREADER'], channels: ['CEXAMPLE'],
    state_path: ':memory:', context_path: 'role.md', context_sha256: '0'.repeat(64),
    router: { base_url: 'https://router.example/v1', key_env: 'EXAMPLE_KEY', models }, model_picker: picker,
    ...(picker ? { health_path: join(dir, 'health.json') } : {}),
  }));
  return path;
}

function mockRouter(extra: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  const requests: Array<Record<string, unknown>> = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    // A described row, so a picker's catalog read logs no model_names_missing.
    if (url.endsWith('/models')) return Response.json({ data: [{ id: 'example-primary-id', description: 'example-1' }] });
    requests.push(JSON.parse(String(init.body)));
    return Response.json({
      model: 'example-served-id',
      choices: [{ message: { content: 'Hello back.', ...extra } }],
      ...extra,
    }, { headers });
  });
  return requests;
}

it('chat replies and scheduled jobs send distinct call sites to the router', async () => {
  mockRouter();
  const requests = vi.spyOn(globalThis, 'fetch');
  const config = loadConfig(configFile(['example-primary-id']));
  const state = new State(config);
  try {
    await receive(config, state, vi.fn(), 'example-event');
    await job(config, state, router(config, 'Role'), {
      members: async () => [config.bot_user], post: async () => '2.000',
    }, { name: 'sweep', runId: 'one', channel: 'CEXAMPLE', prompt: 'Hello', timeout_s: 60 }, new AbortController().signal);
    expect(requests.mock.calls.filter(([url]) => String(url).endsWith('/chat/completions'))
      .map(([, init]) => new Headers(init?.headers).get('krepis-call-site'))).toEqual(['reply 1.000', 'job sweep']);
  } finally {
    state.close();
  }
});

it('model_list_comes_from_config_not_a_frozen_release', async () => {
  const requests = mockRouter();
  for (const id of ['example-first-id', 'example-updated-id']) {
    // A model change in the config takes effect even with surrounding whitespace.
    const config = loadConfig(configFile([` ${id} `]));
    await router(config, 'Example role')(...hello());
  }
  expect(requests.map(({ model }) => model)).toEqual(['example-first-id', 'example-updated-id']);
});

it('bad_config_refuses_once_with_reason', async () => {
  const error = vi.spyOn(log, 'error').mockImplementation(() => log);
  const { argv, exitCode } = process;
  process.argv = ['node', 'cli.js', 'serve', '--config', configFile([])];
  try {
    await import('../src/cli.js');
    expect(process.exitCode).toBe(1);
    expect(error).toHaveBeenCalledExactlyOnceWith({ event: 'command_failed', error: 'invalid_config', fields: ['router.models'] });
  } finally {
    process.argv = argv;
    process.exitCode = exitCode;
  }
});

it('a router URL over plain http is accepted only on this machine, and credentials, a query or a fragment are refused', () => {
  const write = (base_url: string) => {
    const path = join(dir, 'config.json');
    writeFileSync(path, JSON.stringify({
      workspace: 'TEXAMPLE', app: 'AEXAMPLE', bot_user: 'UBOT', users: ['UREADER'], channels: ['CEXAMPLE'],
      state_path: ':memory:', context_path: 'role.md', context_sha256: '0'.repeat(64),
      router: { base_url, key_env: 'EXAMPLE_KEY', models: ['example-model'] },
    }));
    return path;
  };
  for (const base_url of [
    'http://router.example/v1',
    'https://user@router.example/v1',
    'https://user:pass@router.example/v1',
    'https://router.example/v1?x=1',
    'https://router.example/v1#frag',
  ]) {
    expect(() => loadConfig(write(base_url))).toThrow('invalid_config');
  }
  for (const base_url of ['http://127.0.0.1:4000/v1', 'https://router.example/v1']) {
    expect(() => loadConfig(write(base_url))).not.toThrow();
  }
});

it('unknown_router_fields_do_not_fail_a_reply', async () => {
  const headers = { 'x-litellm-attempted-fallbacks': '1', 'x-litellm-model-id': 'Example-ID' };
  mockRouter({ future_field: { metadata: ['new'] } }, headers);
  const config = loadConfig(configFile(['example-primary-id']));
  const state = new State(config);
  const send = vi.fn();
  const info = vi.spyOn(log, 'info').mockImplementation(() => log);
  try {
    const runtime = new Runtime(config, state, router(config, 'Example role'), send, async () => [], undefined, true);
    const result = await runtime.receive({
      event_id: 'example-event', team_id: config.workspace, api_app_id: config.app,
      event: { type: 'message', channel_type: 'im', user: 'UREADER', text: 'Hello',
        channel: 'DREADER', ts: '1.000' },
    }, new AbortController().signal);
    expect(result).toMatchObject({ reply: 'Hello back.', served: 'example-served-id', status: 'delivered' });
    expect(send.mock.calls.map(([, text]) => text)).toEqual(['Got it. I am working on it and will reply here.', 'Hello back.']);
    expect(info).toHaveBeenCalledWith(expect.objectContaining({ event: 'reply_finished', router_headers: headers }));
  } finally {
    state.close();
  }
});

it('router_failure_logs_only_its_diagnosis', async () => {
  vi.stubGlobal('fetch', async (url: string) => url.endsWith('/models') ? Response.json({ data: [] })
    : Response.json({ error: { message: 'Echo: test-key Hello' } }, { status: 500 }));
  const output = (['debug', 'info', 'warn', 'error', 'log'] as const)
    .map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
  const config = loadConfig(configFile(['example-primary-id']));
  const state = new State(config);
  const info = vi.spyOn(log, 'info').mockImplementation(() => log);
  try {
    const runtime = new Runtime(config, state, router(config, 'Example role'), vi.fn(), async () => []);
    await runtime.receive({
      event_id: 'example-event', team_id: config.workspace, api_app_id: config.app,
      event: { type: 'message', channel_type: 'im', user: 'UREADER', text: 'Hello', channel: 'DREADER', ts: '1.000' },
    }, new AbortController().signal);
    expect(info).toHaveBeenLastCalledWith(expect.objectContaining({ event: 'reply_finished',
      error: 'model_down', cause: { error: 'model_down', name: 'AI_APICallError', platform: 'other', status: '5xx' } }));
    expect(JSON.stringify(info.mock.calls)).not.toMatch(/test-key|Hello|Example role/);
    for (const spy of output) expect(spy).not.toHaveBeenCalled();
  } finally {
    state.close();
  }
});

it('credential_read_from_a_named_file_never_needs_the_environment', async () => {
  vi.stubEnv('EXAMPLE_KEY', undefined);
  const config = loadConfig(configFile(['example-model']));
  expect(() => router(config, 'Example role')).toThrow('missing_credential');
  vi.stubEnv('EXAMPLE_KEY_FILE', join(dir, 'absent'));
  expect(() => router(config, 'Example role')).toThrow('missing_credential');
  writeFileSync(join(dir, 'key'), 'file-key\n');
  vi.stubEnv('EXAMPLE_KEY_FILE', join(dir, 'key'));
  let auth: string | null = null;
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    auth = new Headers(init.headers).get('authorization');
    if (_url.endsWith('/models')) return Response.json({ data: [] });
    return Response.json({ model: 'served', choices: [{ message: { content: 'Hi' } }] });
  });
  await router(config, 'Example role')(...hello());
  expect(auth).toBe('Bearer file-key');
});

it('a refused model call is retried once and then answered with a fixed notice; a spent budget is not retried', async () => {
  const config = loadConfig(configFile(['example-primary-id']));
  const state = new State(config);
  vi.spyOn(log, 'info').mockImplementation(() => log);
  try {
    const cases = [
      { body: { error: { message: 'scan timed out', type: 'internal_error' } }, status: 500, calls: 2, notice: NOTICES.model,
        error: 'model_down' },
      { body: { error: { message: 'Budget has been exceeded', type: 'budget_exceeded' } }, status: 422, calls: 1,
        notice: NOTICES.budget, error: 'model_credit' }];
    for (const [index, { body, status, calls, notice, error }] of cases.entries()) {
      let requests = 0;
      vi.stubGlobal('fetch', async (url: string) => {
        if (url.endsWith('/models')) return Response.json({ data: [] });
        requests += 1;
        return Response.json(body, { status });
      });
      const send = vi.fn<(event: unknown, text: string) => Promise<void>>(async () => {});
      const result = await new Runtime(config, state, router(config, 'Example role'), send, async () => [], undefined, true).receive({
        event_id: `example-event-${index}`, team_id: config.workspace, api_app_id: config.app,
        event: { type: 'message', channel_type: 'im', user: 'UREADER', text: 'Hello', channel: 'DREADER', ts: '1.000' },
      }, new AbortController().signal);
      expect(result).toMatchObject({ status: 'failed', error });
      expect(requests).toBe(calls);
      expect(send.mock.calls.map(([, text]) => text)).toEqual(['Got it. I am working on it and will reply here.', notice]);
    }
    // A retry that succeeds is the reply; the person never sees the notice.
    let requests = 0;
    vi.stubGlobal('fetch', async (url: string) => {
      if (url.endsWith('/models')) return Response.json({ data: [] });
      return ++requests === 1 ? Response.json({ error: { message: 'x' } }, { status: 500 })
        : Response.json({ model: 'served', choices: [{ message: { content: 'Hi' } }] });
    });
    const send = vi.fn<(event: unknown, text: string) => Promise<void>>(async () => {});
    expect(await new Runtime(config, state, router(config, 'Example role'), send, async () => [], undefined, true).receive({
      event_id: 'example-event-retry', team_id: config.workspace, api_app_id: config.app,
      event: { type: 'message', channel_type: 'im', user: 'UREADER', text: 'Hello', channel: 'DREADER', ts: '1.000' },
    }, new AbortController().signal)).toMatchObject({ status: 'delivered' });
    expect(send.mock.calls.map(([, text]) => text)).toEqual(['Got it. I am working on it and will reply here.', 'Hi']);
  } finally {
    state.close();
  }
});

// A turn whose last model was down was rerun whole, retrying a first model's setup failure and alarming twice.
it('retry_reran_settled_failures: a turn is tried again only when every model was down', async () => {
  const config = loadConfig(configFile(['example-first', 'example-second']));
  const state = new State(config);
  vi.spyOn(log, 'info').mockImplementation(() => log);
  vi.spyOn(log, 'warn').mockImplementation(() => log);
  const error = vi.spyOn(log, 'error').mockImplementation(() => log);
  try {
    for (const [index, [first, calls]] of ([[401, 2], [503, 4]] as const).entries()) {
      const requests: string[] = [];
      vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
        if (url.endsWith('/models')) return Response.json({ data: [] });
        const model = String(JSON.parse(String(init.body)).model);
        requests.push(model);
        return Response.json({ error: { message: 'x' } }, { status: model === 'example-first' ? first : 503 });
      });
      const result = await new Runtime(config, state, router(config, 'Example role'), vi.fn(async () => {}), async () => [],
        undefined, true).receive({
        event_id: `example-event-${index}`, team_id: config.workspace, api_app_id: config.app,
        event: { type: 'message', channel_type: 'im', user: 'UREADER', text: 'Hello', channel: 'DREADER', ts: '1.000' },
      }, new AbortController().signal);
      expect(result).toMatchObject({ status: 'failed', error: 'model_down' });
      expect(requests).toHaveLength(calls);
    }
    expect(error).toHaveBeenCalledOnce();
  } finally {
    state.close();
  }
});

const pickable = ['example-primary-id', 'example-second-id', 'example-third-id'];

it('the next request starts with the picked model and sends one name', async () => {
  const requests = mockRouter();
  const warn = vi.spyOn(log, 'warn').mockImplementation(() => log);
  const config = loadConfig(configFile(pickable, { choosers: ['UREADER'] }));
  let pick: string | null = 'example-third-id';
  const answer = router(config, 'Example role', () => pick, () => ['example-third-id']);
  await answer(...hello());
  pick = null;
  await answer(...hello());
  expect(requests.map(({ model, fallbacks }) => [model, fallbacks])).toEqual([
    ['example-third-id', undefined],
    ['example-primary-id', undefined],
  ]);
  expect(warn).not.toHaveBeenCalled();
  // With no pick, the fallbacks keep the config's own order, unsorted.
  const unsorted = loadConfig(configFile(['example-primary-id', 'example-third-id', 'example-second-id']));
  await router(unsorted, 'Example role')(...hello());
  expect(requests.at(-1)).toEqual({
    model: 'example-primary-id',
    messages: [{ role: 'system', content: 'Example role' }, { role: 'user', content: 'Hello' }],
  });
});

it('the shared notes go as their own system message after the role, read again for each request', async () => {
  const requests = mockRouter();
  const config = loadConfig(configFile(['example-primary-id']));
  let notes = '';
  const answer = router(config, 'Example role', undefined, undefined, undefined, () => notes);
  await answer(...hello());
  notes = 'Teammates notes [{"fact":"x"}]';
  await answer(...hello());
  expect(requests.map(({ messages }) => messages)).toEqual([
    [{ role: 'system', content: 'Example role' }, { role: 'user', content: 'Hello' }],
    [{ role: 'system', content: 'Example role' }, { role: 'system', content: notes }, { role: 'user', content: 'Hello' }],
  ]);
});

it('a pick the router no longer lists falls back to config order', async () => {
  const requests = mockRouter();
  const warn = vi.spyOn(log, 'warn').mockImplementation(() => log);
  const config = loadConfig(configFile(pickable, { choosers: ['UREADER'] }));
  const state = new State(config);
  state.setPick('example-third-id', 'UREADER', 'then');
  let listed: string[] | null = null;
  const answer = router(config, 'Example role', (ids) => state.getPick(ids)?.model ?? null, () => listed);
  try {
    await answer(...hello());
    expect(state.getPick()?.model).toBe('example-third-id');
    listed = ['example-second-id'];
    await answer(...hello());
    expect(state.getPick()).toBeNull();
    await answer(...hello());
    expect(requests.map(({ model }) => model)).toEqual(Array(3).fill('example-primary-id'));
    expect(requests[1]).not.toHaveProperty('fallbacks');
    expect(warn).toHaveBeenCalledExactlyOnceWith({ event: 'model_pick_cleared', model: 'example-third-id' });
  } finally {
    state.close();
  }
});

it('the picker requests names for this key and keeps the last good list', async () => {
  const config = loadConfig(configFile(pickable, { choosers: ['UREADER'] }));
  const warn = vi.spyOn(log, 'warn').mockImplementation(() => log);
  const headers: Headers[] = [];
  const legacy = [{ id: 'example-b' }, { id: 'example-a' }, { id: 'example-a' }];
  let data: unknown = [...legacy, { id: 'example', display_name: 'Example (API)', description: 'example-5.6' }];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    expect(String(url)).toBe('https://router.example/v1/models');
    headers.push(new Headers(init.headers));
    return Response.json({ data });
  });
  const models = catalog(config, true);
  const signal = new AbortController().signal;
  expect(models.pickable).toBeNull();
  expect(await models.refresh(signal)).toEqual(['example']);
  // The headerless read for modes, and the named read for the picker, both with this key.
  expect(headers.map((sent) => [sent.get('authorization'), sent.get('anthropic-version')])).toEqual([
    ['Bearer test-key', null], ['Bearer test-key', '2023-06-01']]);
  data = null;
  await expect(models.refresh(signal)).rejects.toThrow();
  expect(models.pickable).toEqual(['example']);
  expect(models.name('example')).toBe('Example (API)');
  expect(models.version('example')).toBe('example-5.6');
  expect(warn).not.toHaveBeenCalled();
  data = legacy;
  expect(await models.refresh(signal)).toEqual(['example-a', 'example-b']);
  expect(warn).toHaveBeenCalledExactlyOnceWith({ event: 'model_names_missing' });
  // Without `picker`, as every caller but serve builds it, the list is the headerless one even with a picker configured.
  await catalog(config).refresh(signal);
  expect(headers.at(-1)!.has('anthropic-version')).toBe(false);
  expect(warn).toHaveBeenCalledTimes(1);
});

// The named list (with anthropic-version) once came without `mode`, so a picker hid every plan model from the router.
it('plan_mode_lost_with_picker: modes come from the headerless list in the same refresh, and a failed read keeps both', async () => {
  const config = loadConfig(configFile(pickable, { choosers: ['UREADER'] }));
  vi.spyOn(log, 'warn').mockImplementation(() => log);
  let named: unknown = [{ id: 'example-plan', display_name: 'Example (plan)', description: 'example-5.6' },
    { id: 'example-api', display_name: 'Example (API)', description: 'example-5.6' }];
  let modes: unknown = [{ id: 'example-plan', mode: 'claude-plan' }, { id: 'example-api', mode: 'chat' }];
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) =>
    Response.json({ data: new Headers(init.headers).has('anthropic-version') ? named : modes }));
  const models = catalog(config, true);
  const signal = new AbortController().signal;
  expect(await models.refresh(signal)).toEqual(['example-api', 'example-plan']);
  expect(models.kind('example-plan')).toBe('plan');
  expect(models.kind('example-api')).toBe('api');
  expect(models.name('example-plan')).toBe('Example (plan)');
  // Either read failing leaves names and modes as they were.
  modes = null;
  named = [{ id: 'example-other', display_name: 'Other', description: 'v2' }];
  await expect(models.refresh(signal)).rejects.toThrow();
  expect(models.pickable).toEqual(['example-api', 'example-plan']);
  expect(models.kind('example-plan')).toBe('plan');
});

// A named list with a mode for one model and none for a plan model once skipped the headerless read, so the plan
// model went to the API and past its requester check.
it('plan_mode_lost_per_model: a mode the named list leaves out is read from the headerless list', async () => {
  const config = loadConfig(configFile(pickable, { choosers: ['UREADER'] }));
  const named = [{ id: 'example-plan', display_name: 'Example (plan)', description: 'example-5.6' },
    { id: 'example-api', mode: 'chat', display_name: 'Example (API)', description: 'example-5.6' }];
  const modes = [{ id: 'example-plan', mode: 'claude-plan' }, { id: 'example-api' }];
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) =>
    Response.json({ data: new Headers(init.headers).has('anthropic-version') ? named : modes }));
  const models = catalog(config, true);
  await models.refresh(new AbortController().signal);
  expect([models.kind('example-plan'), models.kind('example-api'), models.kind('example-unlisted')]).toEqual(['plan', 'api', null]);
});

// Only claude-plan counted as a plan, so a ChatGPT plan model went to the API path, which the router refuses.
it.each(['claude-plan', 'chatgpt-plan'])('plan_mode_sent_as_api: mode %s starts the plan connector', async (mode) => {
  vi.stubGlobal('fetch', async () => Response.json({ data: [{ id: 'example-plan', mode }, { id: 'example-api', mode: 'chat' }] }));
  const models = catalog(loadConfig(configFile(pickable, { choosers: ['UREADER'] })), true);
  await models.refresh(new AbortController().signal);
  expect([models.kind('example-plan'), models.kind('example-api')]).toEqual(['plan', 'api']);
});

// A failed model list once ended every job and script turn, although their configured models need no list.
it('catalog_failure_blocked_scheduled_work: API models still answer, and an unclassified model is refused to outsiders', async () => {
  const config = loadConfig(configFile(['example-first']));
  const requests: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/models')) return Response.json({ error: { message: 'down' } }, { status: 503 });
    requests.push(String(JSON.parse(String(init.body)).model));
    return Response.json({ model: 'example-first', choices: [{ message: { content: 'Hi' } }] });
  });
  const warn = vi.spyOn(log, 'warn').mockImplementation(() => log);
  await expect(router(config, 'Role')(...hello(), 'example-job')).resolves.toMatchObject({ served: 'example-first' });
  expect(warn).toHaveBeenCalledWith(expect.objectContaining({ event: 'model_list_failed', event_id: 'example-job', error: 'router_models_failed', status: '5xx' }));
  // The model may be a plan model, so a requester outside users is never sent to it.
  await expect(router(config, 'Role')(...hello(), 'example-event', 'UOUTSIDER'))
    .rejects.toThrow('model_requester_refused');
  expect(requests).toEqual(['example-first']);
});

// budget_exceeded once overrode any status: a 400 moved on instead of stopping, and a 401 skipped the setup alarm.
it('budget_type_overrode_status: only a 422 budget_exceeded is a spent budget', async () => {
  const config = loadConfig(configFile(['example-first', 'example-second']));
  let status = 400;
  const requests: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/models')) return Response.json({ data: [] });
    requests.push(String(JSON.parse(String(init.body)).model));
    return requests.length === 1 ? Response.json({ error: { message: 'x', type: 'budget_exceeded' } }, { status })
      : Response.json({ model: 'example-second', choices: [{ message: { content: 'Hi' } }] });
  });
  vi.spyOn(log, 'warn').mockImplementation(() => log);
  const error = vi.spyOn(log, 'error').mockImplementation(() => log);
  await expect(router(config, 'Role')(...hello())).rejects.toThrow('model_invalid');
  expect(requests).toEqual(['example-first']);
  status = 401;
  requests.length = 0;
  await expect(router(config, 'Role')(...hello(), 'example-event')).resolves
    .toMatchObject({ fallback: { from: 'example-first', error: 'model_setup' } });
  expect(error).toHaveBeenCalledExactlyOnceWith({ event: 'model_setup_failed', event_id: 'example-event', model: 'example-first', next: true });
});

it.each([
  [429, 'model_limit', true], [402, 'model_credit', true], [503, 'model_down', true],
  // A router that doesn't yet map its upstream failures to 503 still moves on to the next model.
  [500, 'model_down', true], [502, 'model_down', true], [504, 'model_down', true],
  // The same router's spent budget before its fixed statuses: 422 with LiteLLM's budget_exceeded.
  [422, 'model_credit', true],
] as const)('handles HTTP %i as %s before deciding whether to ask the next model', async (status, code, next) => {
  const config = loadConfig(configFile(['example-first', 'example-second']));
  const requests: Array<Record<string, unknown>> = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/models')) return Response.json({ data: [] });
    requests.push(JSON.parse(String(init.body)));
    return requests.length === 1 ? Response.json({ error: { message: 'upstream detail', ...status === 422 ? { type: 'budget_exceeded' } : {} } }, { status })
      : Response.json({ model: 'example-second', choices: [{ message: { content: 'Hi' } }] });
  });
  const warn = vi.spyOn(log, 'warn').mockImplementation(() => log);
  const run = router(config, 'Example role')(...hello());
  if (next) {
    await expect(run).resolves.toMatchObject({ served: 'example-second' });
    expect(warn.mock.calls).toEqual([[{ event: 'model_failed', event_id: undefined, model: 'example-first', error: code, next }]]);
  } else {
    await expect(run).rejects.toThrow(code);
    expect(warn).not.toHaveBeenCalled();
  }
  expect(requests.map(({ model, fallbacks }) => [model, fallbacks])).toEqual(next
    ? [['example-first', undefined], ['example-second', undefined]] : [['example-first', undefined]]);
});

// A sign-in failure on one model once ended the turn although another model, on another key or account, could answer.
it('setup_failure_moves_to_next_model', async () => {
  const config = loadConfig(configFile(['example-first', 'example-second']));
  const requests: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/models')) return Response.json({ data: [] });
    requests.push(String(JSON.parse(String(init.body)).model));
    return requests.length === 1 ? Response.json({ error: { message: 'bad key test-key' } }, { status: 401 })
      : Response.json({ model: 'example-second', choices: [{ message: { content: 'Hi' } }] });
  });
  const error = vi.spyOn(log, 'error').mockImplementation(() => log);
  const warn = vi.spyOn(log, 'warn').mockImplementation(() => log);
  await expect(router(config, 'Example role')(...hello(), 'example-event')).resolves
    .toMatchObject({ reply: 'Hi', served: 'example-second', fallback: { from: 'example-first', error: 'model_setup' } });
  expect(requests).toEqual(['example-first', 'example-second']);
  expect(error.mock.calls).toEqual([[{ event: 'model_setup_failed', event_id: 'example-event', model: 'example-first', next: true }]]);
  expect(warn).not.toHaveBeenCalled();
  // With no model after it, the setup failure is the outcome, and it is still logged for the operator.
  const alone = loadConfig(configFile(['example-first']));
  requests.length = 0;
  await expect(router(alone, 'Example role')(...hello(), 'example-event')).rejects.toThrow('model_setup');
  expect(error).toHaveBeenLastCalledWith({ event: 'model_setup_failed', event_id: 'example-event', model: 'example-first', next: false });
  // The first model answering is no fallback.
  vi.stubGlobal('fetch', async (url: string) => url.endsWith('/models') ? Response.json({ data: [] })
    : Response.json({ model: 'example-first', choices: [{ message: { content: 'Hi' } }] }));
  await expect(router(config, 'Example role')(...hello())).resolves.toMatchObject({ fallback: null });
});

// A broken sign-in was only a log line while the next model answered, so no check turned red (decision 0030: alert).
it('setup_failure_unseen_while_next_model_answers: the catalog lists the model until one of its calls answers', async () => {
  const config = loadConfig(configFile(['example-first', 'example-second']));
  const inventory = catalog(config);
  let first = 401;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/models')) return Response.json({ data: [] });
    const model = String(JSON.parse(String(init.body)).model);
    return model === 'example-first' && first !== 200 ? Response.json({ error: { message: 'x' } }, { status: first })
      : Response.json({ model, choices: [{ message: { content: 'Hi' } }] });
  });
  vi.spyOn(log, 'error').mockImplementation(() => log);
  vi.spyOn(log, 'warn').mockImplementation(() => log);
  const ask = router(config, 'Role', undefined, undefined, undefined, undefined, inventory);
  expect(inventory.setupFailed).toEqual([]);
  await expect(ask(...hello())).resolves.toMatchObject({ served: 'example-second' });
  expect(inventory.setupFailed).toEqual(['example-first']);
  // Another class of failure neither lists nor clears it.
  first = 503;
  await ask(...hello());
  expect(inventory.setupFailed).toEqual(['example-first']);
  // An empty reply from it is no proof that its setup works again.
  first = 200;
  vi.stubGlobal('fetch', async (url: string) => url.endsWith('/models') ? Response.json({ data: [] })
    : Response.json({ model: 'example-first', choices: [{ message: { content: '  ' } }] }));
  await expect(ask(...hello())).resolves.toMatchObject({ reply: null });
  expect(inventory.setupFailed).toEqual(['example-first']);
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/models')) return Response.json({ data: [] });
    const model = String(JSON.parse(String(init.body)).model);
    return model === 'example-first' && first !== 200 ? Response.json({ error: { message: 'x' } }, { status: first })
      : Response.json({ model, choices: [{ message: { content: 'Hi' } }] });
  });
  await expect(ask(...hello())).resolves.toMatchObject({ served: 'example-first' });
  expect(inventory.setupFailed).toEqual([]);
  first = 503;
  await ask(...hello());
  expect(inventory.setupFailed).toEqual([]);
  // Several are listed in sorted order.
  inventory.setup('example-second', false);
  inventory.setup('example-first', false);
  expect(inventory.setupFailed).toEqual(['example-first', 'example-second']);
});

// A malformed request is refused by every model alike, so trying the next one only spends usage.
it('invalid_request_stops', async () => {
  const config = loadConfig(configFile(['example-first', 'example-second']));
  const requests: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/models')) return Response.json({ data: [] });
    requests.push(String(JSON.parse(String(init.body)).model));
    return Response.json({ error: { message: 'bad request' } }, { status: 400 });
  });
  const warn = vi.spyOn(log, 'warn').mockImplementation(() => log);
  const error = vi.spyOn(log, 'error').mockImplementation(() => log);
  await expect(router(config, 'Example role')(...hello())).rejects.toThrow('model_invalid');
  expect(requests).toEqual(['example-first']);
  expect(warn).not.toHaveBeenCalled();
  expect(error).not.toHaveBeenCalled();
});

it('a requester outside users never starts a plan model and is answered by the next model', async () => {
  const config = loadConfig(configFile(['example-first', 'example-second']));
  const requests: Array<Record<string, unknown>> = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/models')) return Response.json({ data: [{ id: 'example-first', mode: 'claude-plan' }, { id: 'example-second' }] });
    requests.push(JSON.parse(String(init.body)));
    return Response.json({ model: 'example-second', choices: [{ message: { content: 'Hi' } }] });
  });
  const warn = vi.spyOn(log, 'warn').mockImplementation(() => log);
  await expect(router(config, 'Role')(...hello(), 'example-event', 'UOUTSIDER'))
    .resolves.toMatchObject({ served: 'example-second' });
  expect(requests.map(({ model }) => model)).toEqual(['example-second']);
  expect(warn.mock.calls).toEqual([[{ event: 'model_failed', event_id: 'example-event', model: 'example-first',
    error: 'model_requester_refused', next: true }]]);
  // With no model after it, the refusal is the outcome.
  const alone = loadConfig(configFile(['example-first']));
  await expect(router(alone, 'Role')(...hello(), 'example-event', 'UOUTSIDER'))
    .rejects.toThrow('model_requester_refused');
});

// A job or a script once ran on the App Home pick because the shared catalog filled its pickable list.
it('pick_reached_scheduled_work: a job or script never reads the pick or the router list', () => {
  const inventory = { pickable: ['example-second-id'] as readonly string[] };
  // The stored pick is read through State.getPick(listed), which also clears an unlisted pick: a job reads neither.
  const stored = vi.fn<(listed: readonly string[] | null) => string | null>(() => 'example-second-id');
  const scheduled = pickFor(false, stored, inventory);
  expect(scheduled.pickable()).toBeNull();
  expect(scheduled.pick(['example-second-id'])).toBeNull();
  expect(stored).not.toHaveBeenCalled();
  const conversation = pickFor(true, stored, inventory);
  expect(conversation.pickable()).toEqual(['example-second-id']);
  expect(conversation.pick(conversation.pickable())).toBe('example-second-id');
  expect(stored).toHaveBeenCalledExactlyOnceWith(['example-second-id']);
});

// Each of a burst of messages read the list itself, which spent the router's request limit before the first model call.
it('catalog_burst_spent_request_limit: calls that start together share one list read, and one abort ends only its own', async () => {
  let finish!: (rows: { id: string }[]) => void;
  const read = vi.fn(() => new Promise<{ id: string }[]>((resolve) => { finish = resolve; }));
  const shared = new Catalog(read);
  const stop = new AbortController();
  const stopped = shared.load(stop.signal);
  const others = [shared.load(AbortSignal.timeout(5_000)), shared.load(AbortSignal.timeout(5_000))];
  stop.abort();
  await expect(stopped).rejects.toThrow();
  finish([{ id: 'example-model' }]);
  await Promise.all(others);
  expect(read).toHaveBeenCalledTimes(1);
  expect(shared.kind('example-model')).toBe('api');
});

// The first catalog read waited only on the caller's deadline, so a stalled /models spent the whole run.
it('catalog_stall_consumed_deadline: a stalled list read gives up at its own bound and the API model answers', async () => {
  const config = loadConfig(configFile(['example-first']));
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => url.endsWith('/models')
    ? await new Promise((_, reject) => init.signal!.addEventListener('abort', () => reject(init.signal!.reason)))
    : Response.json({ model: 'example-first', choices: [{ message: { content: 'Hi' } }] }));
  const warn = vi.spyOn(log, 'warn').mockImplementation(() => log);
  const stalled = (signal: AbortSignal) => fetch('https://router.example/v1/models', { signal }) as Promise<never>;
  await expect(router(config, 'Role', undefined, undefined, undefined, undefined, new Catalog(stalled, undefined, 50))(
    ...hello(), 'example-job')).resolves.toMatchObject({ served: 'example-first' });
  expect(warn).toHaveBeenCalledWith(expect.objectContaining({ event: 'model_list_failed', event_id: 'example-job', name: 'TimeoutError' }));
  // A caller deadline shorter than the bound still ends the call: the read adds no time to the run.
  const started = performance.now();
  await expect(router(config, 'Role', undefined, undefined, undefined, undefined, new Catalog(stalled, undefined, 60_000))(
    ...hello(AbortSignal.timeout(50)), 'example-job')).rejects.toThrow();
  expect(performance.now() - started).toBeLessThan(5_000);
});

// A job, script, lead run or wiki run once read the picker's named list, depending on it and possibly losing modes.
it('scheduled_work_read_picker_catalog: only serve reads the named list; other work reads the headerless list for modes', async () => {
  const config = loadConfig(configFile(['example-plan', 'example-api'], { choosers: ['UREADER'] }));
  const reads: boolean[] = [];
  const requests: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/models')) {
      reads.push(new Headers(init.headers).has('anthropic-version'));
      return Response.json({ data: [{ id: 'example-plan', mode: 'claude-plan' }, { id: 'example-api', mode: 'chat' }] });
    }
    requests.push(String(JSON.parse(String(init.body)).model));
    return Response.json({ model: 'example-api', choices: [{ message: { content: 'Hi' } }] });
  });
  vi.spyOn(log, 'warn').mockImplementation(() => log);
  // The router as a job, a lead run or the wiki builds it: its own catalog, with the picker configured.
  await expect(router(config, 'Role')(...hello(), 'example-job', 'UOUTSIDER'))
    .resolves.toMatchObject({ served: 'example-api', fallback: { from: 'example-plan', error: 'model_requester_refused' } });
  expect(reads).toEqual([false]);
  expect(requests).toEqual(['example-api']);
  await catalog(config, true).refresh(new AbortController().signal);
  expect(reads).toEqual([false, false, true]);
});

// `eval --models` once stopped when /models was unavailable, although API models need no list.
it('eval_needed_catalog: named models are evaluated without the router list', async () => {
  const config = loadConfig(configFile(['example-first']));
  vi.stubGlobal('fetch', async (url: string) => url.endsWith('/models')
    ? Response.json({ error: { message: 'down' } }, { status: 503 })
    : Response.json({ model: 'example-first', choices: [{ message: { content: 'yes' } }] }));
  vi.spyOn(log, 'warn').mockImplementation(() => log);
  vi.spyOn(log, 'info').mockImplementation(() => log);
  const questions = join(dir, 'questions.json');
  const results = join(dir, 'results.json');
  writeFileSync(questions, JSON.stringify([{ id: 'q1', question: 'Ready?', check: { exact: 'yes' } }]));
  await evaluate(config, 'Role', undefined, questions, results, ['example-first']);
  expect(JSON.parse(readFileSync(results, 'utf8')).summary).toEqual([
    { model: 'example-first', asked: 1, passed: 1, errors: 0, seconds: expect.any(Number) }]);
});

function receive(config: ReturnType<typeof loadConfig>, state: State, send: (event: unknown, text: string) => Promise<void>, id: string) {
  return new Runtime(config, state, router(config, 'Role'), send, async () => [], undefined, true).receive({
    event_id: id, team_id: config.workspace, api_app_id: config.app,
    event: { type: 'message', channel_type: 'im', user: 'UREADER', text: 'Hello', channel: 'DREADER', ts: '1.000' },
  }, new AbortController().signal);
}

// An error with no class after a 401 escaped the router raw, so the runtime reran the whole chain and alarmed twice.
it('unclassified_after_setup_reran_chain: every error is classified and the chain runs once', async () => {
  const config = loadConfig(configFile(['example-first', 'example-second']));
  const state = new State(config);
  const requests: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/models')) return Response.json({ data: [] });
    const model = String(JSON.parse(String(init.body)).model);
    requests.push(model);
    if (model === 'example-second') throw new RangeError('unexpected');
    return Response.json({ error: { message: 'x' } }, { status: 401 });
  });
  vi.spyOn(log, 'info').mockImplementation(() => log);
  vi.spyOn(log, 'warn').mockImplementation(() => log);
  const error = vi.spyOn(log, 'error').mockImplementation(() => log);
  const send = vi.fn<(event: unknown, text: string) => Promise<void>>(async () => {});
  try {
    await expect(receive(config, state, send, 'example-event')).resolves.toMatchObject({ status: 'failed', error: 'model_down' });
    expect(requests).toEqual(['example-first', 'example-second']);
    expect(error).toHaveBeenCalledOnce();
    expect(send.mock.calls.map(([, text]) => text).at(-1)).toBe(NOTICES.model);
  } finally {
    state.close();
  }
});

// The raw budget_exceeded type once chose the notice and the retry over the classified error.
it('budget_type_overrode_class: the notice and retry come only from each model\'s class', async () => {
  const config = loadConfig(configFile(['example-first']));
  const state = new State(config);
  vi.spyOn(log, 'info').mockImplementation(() => log);
  vi.spyOn(log, 'warn').mockImplementation(() => log);
  vi.spyOn(log, 'error').mockImplementation(() => log);
  try {
    for (const [index, [status, error, calls, notice]] of ([
      [500, 'model_down', 2, NOTICES.model], [400, 'model_invalid', 1, NOTICES.refused],
      [401, 'model_setup', 1, NOTICES.model], [422, 'model_credit', 1, NOTICES.budget],
    ] as const).entries()) {
      let requests = 0;
      vi.stubGlobal('fetch', async (url: string) => {
        if (url.endsWith('/models')) return Response.json({ data: [] });
        requests += 1;
        return Response.json({ error: { message: 'x', type: 'budget_exceeded' } }, { status });
      });
      const send = vi.fn<(event: unknown, text: string) => Promise<void>>(async () => {});
      await expect(receive(config, state, send, `example-event-${index}`)).resolves.toMatchObject({ status: 'failed', error });
      expect(requests).toBe(calls);
      expect(send.mock.calls.map(([, text]) => text).at(-1)).toBe(notice);
    }
  } finally {
    state.close();
  }
});

function countingToolbox(max_steps: number) {
  const ran: string[] = [];
  const toolbox = {
    tools: () => ({ bash: tool({ inputSchema: z.object({ command: z.string() }),
      execute: async ({ command }) => { ran.push(command); return 'done'; } }) }),
    max_steps, close: async () => {}, failures: () => ({ failed: 0, window_s: 3600 }),
    exec: async () => { throw new Error('unused'); },
  } as unknown as Toolbox;
  return { toolbox, ran };
}
const toolCall = (model: string) => Response.json({ model, choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant',
  content: null, tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'bash', arguments: '{"command":"x"}' } }] } }] });

it('router_restart_failed_lead_run: a lead retries only the failed request after a tool call', async () => {
  const models = ['example-first', 'example-second'];
  const config = loadConfig(configFile(models));
  const requests: Array<{ model: string; messages: unknown[] }> = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/models')) return Response.json({ data: [] });
    const request = JSON.parse(String(init.body));
    const { model } = request;
    requests.push(request);
    if (requests.length === 1) return toolCall(model);
    if (requests.length <= 3) return Response.json({ error: { message: 'down' } }, { status: 503 });
    return Response.json({ model, choices: [{ message: { content: 'Hi' } }] });
  });
  const { toolbox, ran } = countingToolbox(2);
  const [turns, signal] = hello();
  vi.useFakeTimers();
  try {
    const run = router(config, 'Role', undefined, undefined, toolbox)(turns, signal, ['lead', 'track'],
      undefined, undefined, { models, tried: [] });
    await vi.advanceTimersByTimeAsync(6000);
    await expect(run).resolves.toMatchObject({ reply: 'Hi', steps: 2 });
    expect(ran).toEqual(['x']);
    expect(requests.map(({ model }) => model)).toEqual(Array(4).fill(models[0]));
    expect(requests[1]?.messages).toContainEqual(expect.objectContaining({ role: 'tool', content: 'done' }));
    expect(requests.slice(2)).toEqual([requests[1], requests[1]]);
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  [429, 'model_limit'], [402, 'model_credit'], [503, 'model_down'], [401, 'model_setup'],
] as const)('retry_error_lost_its_class: the final HTTP %i determines the failure', (statusCode, code) => {
  const last = new APICallError({ message: 'failed', url: 'https://example.com', requestBodyValues: {}, statusCode });
  expect(classify(new RetryError({ message: 'failed', reason: 'maxRetriesExceeded', errors: [new Error(), last] })))
    .toBe(code);
});

it.each([
  [[503], [0, 2, 6, 14, 30, 62, 126, 254], 'model_down'],
  [[503, 429], [0, 2], 'model_limit'],
  [[429], [0], 'model_limit'],
  [[409], [0], 'model_invalid'],
] as const)('lead retries HTTP %j only while the model is down, without spending another step', async (statuses, waits, error) => {
  const models = ['example-first', 'example-second'];
  const config = loadConfig(configFile(models));
  const asked: string[] = [];
  const times: number[] = [];
  const { toolbox } = countingToolbox(2);
  vi.spyOn(log, 'warn').mockImplementation(() => log);
  vi.useFakeTimers();
  try {
    const start = Date.now();
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (url.endsWith('/models')) return Response.json({ data: [] });
      const { model } = JSON.parse(String(init.body));
      asked.push(model);
      if (model === models[0]) {
        const status = statuses[times.length] ?? statuses[0];
        times.push((Date.now() - start) / 1000);
        return Response.json({ error: { message: 'failed' } }, { status });
      }
      return Response.json({ model, choices: [{ message: { content: 'Hi' } }] });
    });
    const tried: Attempt[] = [];
    const [turns, signal] = hello();
    const run = router(config, 'Role', undefined, undefined, toolbox)(turns, signal, ['lead', 'track'],
      undefined, undefined, { models, tried }).catch((failure: unknown) => failure);
    await vi.runAllTimersAsync();
    expect(times).toEqual(waits);
    expect(tried).toEqual([{ model: models[0], error, requests: 1 }]);
    if (error === 'model_invalid') {
      expect(asked).toEqual([models[0]]);
      expect(await run).toMatchObject({ message: error });
    } else {
      expect(asked).toEqual([...waits.map(() => models[0]), models[1]]);
      expect(await run).toMatchObject({ reply: 'Hi', fallback: { from: models[0], error } });
    }
  } finally {
    vi.useRealTimers();
  }
});

it('a lead deadline interrupts outage backoff without another request or fallback', async () => {
  const config = loadConfig(configFile(['example-first', 'example-second']));
  const post = vi.fn(async () => Response.json({ error: { message: 'down' } }, { status: 503 }));
  vi.stubGlobal('fetch', async (url: string) => url.endsWith('/models') ? Response.json({ data: [] }) : post());
  const controller = new AbortController();
  const [turns, signal] = hello(controller.signal);
  vi.useFakeTimers();
  try {
    const run = router(config, 'Role')(turns, signal, ['lead', 'track']).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(1000);
    controller.abort(new DOMException('Deadline', 'TimeoutError'));
    await vi.advanceTimersByTimeAsync(0);
    expect(await run).toBe(signal.reason);
    expect(post).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

// Each fallback model started with the whole step allowance again, so one reply could spend it twice.
it('fallback_reset_step_budget: the next model gets only the steps the chain has left', async () => {
  const config = loadConfig(configFile(['example-first', 'example-second']));
  const requests: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/models')) return Response.json({ data: [] });
    const model = String(JSON.parse(String(init.body)).model);
    requests.push(model);
    return model === 'example-first' ? Response.json({ error: { message: 'x' } }, { status: 503 }) : toolCall(model);
  });
  vi.spyOn(log, 'warn').mockImplementation(() => log);
  const { toolbox, ran } = countingToolbox(3);
  await expect(router(config, 'Role', undefined, undefined, toolbox)(...hello()))
    .rejects.toThrow('tool_step_limit');
  expect(requests).toEqual(['example-first', 'example-second', 'example-second']);
  expect(ran).toHaveLength(2);
});

// A model that ran a tool and then failed was followed by another model, or a rerun, that ran its tools again.
it.each(['reply', 'lead'] as const)('fallback_after_tools_repeated_effects (%s): a model that ran a tool ends the chain', async (part) => {
  const config = loadConfig(configFile(['example-first', 'example-second']));
  const requests: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/models')) return Response.json({ data: [] });
    const model = String(JSON.parse(String(init.body)).model);
    requests.push(model);
    return requests.length === 1 ? toolCall(model) : Response.json({ error: { message: 'x' } }, { status: 503 });
  });
  vi.spyOn(log, 'warn').mockImplementation(() => log);
  const { toolbox, ran } = countingToolbox(5);
  const [turns, signal] = hello();
  vi.useFakeTimers();
  try {
    const run = router(config, 'Role', undefined, undefined, toolbox)(turns, signal, [part, 'example'])
      .catch((error: unknown) => error);
    await vi.runAllTimersAsync();
    const failed = await run;
    expect(failed).toBeInstanceOf(ModelError);
    expect(failed).toMatchObject({ message: 'model_down', retry: false,
      chain: [{ model: 'example-first', error: 'model_down', requests: 2 }] });
    expect(requests).toEqual(Array(part === 'lead' ? 9 : 2).fill('example-first'));
    expect(ran).toEqual(['x']);
  } finally {
    vi.useRealTimers();
  }
});

// A failed model was charged one step although the SDK had made two requests (an unknown tool call, then a 503), so
// the chain could spend more than max_steps.
it('unknown_tool_then_503_overspent: every request counts where it is made, and a model with tool calls ends the chain', async () => {
  const config = loadConfig(configFile(['example-first', 'example-second']));
  const requests: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/models')) return Response.json({ data: [] });
    const model = String(JSON.parse(String(init.body)).model);
    requests.push(model);
    if (requests.length > 1) return Response.json({ error: { message: 'x' } }, { status: 503 });
    return Response.json({ model, choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: null,
      tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'unknown', arguments: '{}' } }] } }] });
  });
  vi.spyOn(log, 'warn').mockImplementation(() => log);
  const { toolbox, ran } = countingToolbox(2);
  const failed = await router(config, 'Role', undefined, undefined, toolbox)(...hello())
    .catch((error: unknown) => error);
  expect(failed).toMatchObject({ message: 'model_down', retry: false,
    chain: [{ model: 'example-first', error: 'model_down', requests: 2 }] });
  expect(requests).toEqual(['example-first', 'example-first']);
  expect(ran).toEqual([]);
});

// OpenAI refuses tools with reasoning on chat completions; the router lists such a model with mode `responses`.
it('responses_model_sent_to_chat_completions: a responses-mode model runs its tool steps over /responses with store off', async () => {
  const config = loadConfig(configFile(['example-responses']));
  const bodies: Array<{ store: boolean; include: string[]; input: Array<Record<string, unknown>> }> = [];
  const response = (output: unknown) => Response.json({ id: 'resp_1', created_at: 0, model: 'example-responses',
    status: 'completed', output, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } });
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/models')) return Response.json({ data: [{ id: 'example-responses', mode: 'responses' }] });
    expect(url).toBe('https://router.example/v1/responses');
    bodies.push(JSON.parse(String(init.body)));
    return bodies.length === 1
      ? response([{ type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'sealed' },
        { type: 'function_call', id: 'fc_1', call_id: 'call-1', name: 'bash', arguments: '{"command":"x"}' }])
      : response([{ type: 'message', id: 'msg_1', role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text: 'Hello back.', annotations: [] }] }]);
  });
  const { toolbox, ran } = countingToolbox(5);
  await expect(router(config, 'role', undefined, undefined, toolbox)(...hello()))
    .resolves.toMatchObject({ reply: 'Hello back.', served: 'example-responses' });
  expect(ran).toEqual(['x']);
  for (const body of bodies) expect(body).toMatchObject({ store: false, include: ['reasoning.encrypted_content'] });
  expect(bodies[1]?.input).toEqual(expect.arrayContaining([
    expect.objectContaining({ type: 'reasoning', encrypted_content: 'sealed' }),
    expect.objectContaining({ type: 'function_call_output', call_id: 'call-1' })]));
});

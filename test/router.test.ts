import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import { catalog, router } from '../src/router.js';
import { log, NOTICES, Runtime } from '../src/runtime.js';
import { State } from '../src/state.js';

let dir: string;
const hello = [{ role: 'user', content: 'Hello' }] as const;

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
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    requests.push(JSON.parse(String(init.body)));
    return Response.json({
      model: 'example-served-id',
      choices: [{ message: { content: 'Hello back.', ...extra } }],
      ...extra,
    }, { headers });
  });
  return requests;
}

it('model_list_comes_from_config_not_a_frozen_release', async () => {
  const requests = mockRouter();
  for (const id of ['example-first-id', 'example-updated-id']) {
    // A model change in the config takes effect even with surrounding whitespace.
    const config = loadConfig(configFile([` ${id} `]));
    await router(config, 'Example role')(hello, new AbortController().signal);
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
  vi.stubGlobal('fetch', async () => Response.json({ error: { message: 'Echo: test-key Hello' } }, { status: 500 }));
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
      error: 'router_request_failed', cause: { error: 'unexpected_error', name: 'AI_APICallError', platform: 'other', status: '5xx' } }));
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
    return Response.json({ model: 'served', choices: [{ message: { content: 'Hi' } }] });
  });
  await router(config, 'Example role')(hello, new AbortController().signal);
  expect(auth).toBe('Bearer file-key');
});

it('a refused model call is retried once and then answered with a fixed notice; a spent budget is not retried', async () => {
  const config = loadConfig(configFile(['example-primary-id']));
  const state = new State(config);
  vi.spyOn(log, 'info').mockImplementation(() => log);
  try {
    const cases = [
      { body: { error: { message: 'scan timed out', type: 'internal_error' } }, status: 500, calls: 2, notice: NOTICES.model },
      { body: { error: { message: 'Budget has been exceeded', type: 'budget_exceeded' } }, status: 422, calls: 1,
        notice: NOTICES.budget }];
    for (const [index, { body, status, calls, notice }] of cases.entries()) {
      let requests = 0;
      vi.stubGlobal('fetch', async () => { requests += 1; return Response.json(body, { status }); });
      const send = vi.fn<(event: unknown, text: string) => Promise<void>>(async () => {});
      const result = await new Runtime(config, state, router(config, 'Example role'), send, async () => [], undefined, true).receive({
        event_id: `example-event-${index}`, team_id: config.workspace, api_app_id: config.app,
        event: { type: 'message', channel_type: 'im', user: 'UREADER', text: 'Hello', channel: 'DREADER', ts: '1.000' },
      }, new AbortController().signal);
      expect(result).toMatchObject({ status: 'failed', error: 'router_request_failed' });
      expect(requests).toBe(calls);
      expect(send.mock.calls.map(([, text]) => text)).toEqual(['Got it. I am working on it and will reply here.', notice]);
    }
    // A retry that succeeds is the reply; the person never sees the notice.
    let requests = 0;
    vi.stubGlobal('fetch', async () => (requests += 1) === 1 ? Response.json({ error: { message: 'x' } }, { status: 500 })
      : Response.json({ model: 'served', choices: [{ message: { content: 'Hi' } }] }));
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

const pickable = ['example-primary-id', 'example-second-id', 'example-third-id'];

it('the next request starts with the picked model and keeps the rest as fallbacks', async () => {
  const requests = mockRouter();
  const warn = vi.spyOn(log, 'warn').mockImplementation(() => log);
  const config = loadConfig(configFile(pickable, { choosers: ['UREADER'] }));
  let pick: string | null = 'example-third-id';
  const answer = router(config, 'Example role', () => pick, () => ['example-third-id']);
  await answer(hello, new AbortController().signal);
  pick = null;
  await answer(hello, new AbortController().signal);
  expect(requests.map(({ model, fallbacks }) => [model, fallbacks])).toEqual([
    ['example-third-id', ['example-primary-id', 'example-second-id']],
    ['example-primary-id', ['example-second-id', 'example-third-id']],
  ]);
  expect(warn).not.toHaveBeenCalled();
  // With no pick, the fallbacks keep the config's own order, unsorted.
  const unsorted = loadConfig(configFile(['example-primary-id', 'example-third-id', 'example-second-id']));
  await router(unsorted, 'Example role')(hello, new AbortController().signal);
  expect(requests.at(-1)).toEqual({
    model: 'example-primary-id',
    fallbacks: ['example-third-id', 'example-second-id'],
    messages: [{ role: 'system', content: 'Example role' }, { role: 'user', content: 'Hello' }],
  });
});

it('the shared notes go as their own system message after the role, read again for each request', async () => {
  const requests = mockRouter();
  const config = loadConfig(configFile(['example-primary-id']));
  let notes = '';
  const answer = router(config, 'Example role', undefined, undefined, undefined, () => notes);
  await answer(hello, new AbortController().signal);
  notes = 'Teammates notes [{"fact":"x"}]';
  await answer(hello, new AbortController().signal);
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
    await answer(hello, new AbortController().signal);
    expect(state.getPick()?.model).toBe('example-third-id');
    listed = ['example-second-id'];
    await answer(hello, new AbortController().signal);
    expect(state.getPick()).toBeNull();
    await answer(hello, new AbortController().signal);
    expect(requests.map(({ model }) => model)).toEqual(Array(3).fill('example-primary-id'));
    expect(requests[1]).toMatchObject({ fallbacks: ['example-second-id', 'example-third-id'] });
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
  const models = catalog(config);
  const signal = new AbortController().signal;
  expect(models.pickable).toBeNull();
  expect(await models.refresh(signal)).toEqual(['example']);
  expect(headers[0]!.get('authorization')).toBe('Bearer test-key');
  expect(headers[0]!.get('anthropic-version')).toBe('2023-06-01');
  data = null;
  await expect(models.refresh(signal)).rejects.toThrow();
  expect(models.pickable).toEqual(['example']);
  expect(models.name('example')).toBe('Example (API)');
  expect(models.version('example')).toBe('example-5.6');
  expect(warn).not.toHaveBeenCalled();
  data = legacy;
  expect(await models.refresh(signal)).toEqual(['example-a', 'example-b']);
  expect(warn).toHaveBeenCalledExactlyOnceWith({ event: 'model_names_missing' });
  await catalog({ ...config, model_picker: undefined }).refresh(signal);
  expect(headers.at(-1)!.has('anthropic-version')).toBe(false);
  expect(warn).toHaveBeenCalledTimes(1);
});

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import { catalog, router } from '../src/router.js';
import { log, Runtime } from '../src/runtime.js';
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

function configFile(models: string[], picker?: { choosers: string[]; hide?: string[] }) {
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
    expect(error).toHaveBeenCalledExactlyOnceWith({ event: 'command_failed', error: 'invalid_config' });
  } finally {
    process.argv = argv;
    process.exitCode = exitCode;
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
    const runtime = new Runtime(config, state, router(config, 'Example role'), send, async () => []);
    const result = await runtime.receive({
      event_id: 'example-event', team_id: config.workspace, api_app_id: config.app,
      event: { type: 'message', channel_type: 'im', user: 'UREADER', text: 'Hello',
        channel: 'DREADER', ts: '1.000' },
    }, new AbortController().signal);
    expect(result).toMatchObject({ reply: 'Hello back.', served: 'example-served-id', status: 'delivered' });
    expect(send).toHaveBeenCalledExactlyOnceWith(expect.anything(), 'Hello back.');
    expect(info).toHaveBeenCalledWith(expect.objectContaining({ event: 'reply_finished', router_headers: headers }));
  } finally {
    state.close();
  }
});

it('router_failure_logs_only_its_diagnosis', async () => {
  // A debug level in the environment must not turn the SDK's own request logging back on.
  vi.stubEnv('OPENAI_LOG', 'debug');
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
      error: 'router_request_failed', cause: { error: 'unexpected_error', name: 'Error', status: '5xx' } }));
    expect(JSON.stringify(info.mock.calls)).not.toMatch(/test-key|Hello|Example role/);
    for (const spy of output) expect(spy).not.toHaveBeenCalled();
  } finally {
    state.close();
  }
});

it('fallbacks_sent_in_config_order', async () => {
  const requests = mockRouter();
  const config = loadConfig(configFile(['example-primary-id', 'example-third-id', 'example-second-id']));
  await router(config, 'Example role')(hello, new AbortController().signal);
  expect(requests).toEqual([{
    model: 'example-primary-id',
    fallbacks: ['example-third-id', 'example-second-id'],
    messages: [{ role: 'system', content: 'Example role' }, { role: 'user', content: 'Hello' }],
  }]);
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
});

it('a pick the router no longer lists falls back to config order', async () => {
  const requests = mockRouter();
  const warn = vi.spyOn(log, 'warn').mockImplementation(() => log);
  const config = loadConfig(configFile(pickable, { choosers: ['UREADER'] }));
  let listed: string[] | null = ['example-second-id'];
  const answer = router(config, 'Example role', () => 'example-third-id', () => listed);
  await answer(hello, new AbortController().signal);
  // Before the router list is known, a stored pick waits rather than counting as stale.
  listed = null;
  await answer(hello, new AbortController().signal);
  expect(requests.map(({ model }) => model)).toEqual(['example-primary-id', 'example-primary-id']);
  expect(requests[0]).toMatchObject({ fallbacks: ['example-second-id', 'example-third-id'] });
  expect(warn).toHaveBeenCalledExactlyOnceWith({ event: 'model_pick_stale' });
});

it('the picker lists the router models for this key, less hidden ids, and keeps the last good list', async () => {
  const config = loadConfig(configFile(pickable, { choosers: ['UREADER'], hide: ['example-direct-.*', 'example-x'] }));
  const auth: string[] = [];
  let reply: Response | Error = Response.json({ object: 'list', data: ['example-b', 'example-direct-one', 'example-a',
    'example-xy', 'example-x', 'example-a'].map((id) => ({ id, object: 'model', created: 0, owned_by: 'example' })) });
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    expect(String(url)).toBe('https://router.example/v1/models');
    auth.push(String(new Headers(init.headers).get('authorization')));
    if (reply instanceof Error) throw reply;
    return reply;
  });
  const models = catalog(config);
  expect(models.pickable).toBeNull();
  // A pattern matches the whole id, so example-x hides example-x but not example-xy.
  expect(await models.refresh(new AbortController().signal)).toEqual(['example-a', 'example-b', 'example-xy']);
  reply = new Error('down');
  await expect(models.refresh(new AbortController().signal)).rejects.toThrow();
  expect(models.pickable).toEqual(['example-a', 'example-b', 'example-xy']);
  expect(auth[0]).toBe('Bearer test-key');
  // A hide pattern that does not compile is refused with the config.
  expect(() => loadConfig(configFile(pickable, { choosers: ['UREADER'], hide: ['('] }))).toThrow('invalid_config');
});

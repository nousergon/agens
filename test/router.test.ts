import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import { catalog, pickFor, router } from '../src/router.js';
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
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/models')) return Response.json({ data: [] });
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
  await router(config, 'Example role')(hello, new AbortController().signal);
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

const pickable = ['example-primary-id', 'example-second-id', 'example-third-id'];

it('the next request starts with the picked model and sends one name', async () => {
  const requests = mockRouter();
  const warn = vi.spyOn(log, 'warn').mockImplementation(() => log);
  const config = loadConfig(configFile(pickable, { choosers: ['UREADER'] }));
  let pick: string | null = 'example-third-id';
  const answer = router(config, 'Example role', () => pick, () => ['example-third-id']);
  await answer(hello, new AbortController().signal);
  pick = null;
  await answer(hello, new AbortController().signal);
  expect(requests.map(({ model, fallbacks }) => [model, fallbacks])).toEqual([
    ['example-third-id', undefined],
    ['example-primary-id', undefined],
  ]);
  expect(warn).not.toHaveBeenCalled();
  // With no pick, the fallbacks keep the config's own order, unsorted.
  const unsorted = loadConfig(configFile(['example-primary-id', 'example-third-id', 'example-second-id']));
  await router(unsorted, 'Example role')(hello, new AbortController().signal);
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
  let listed: string[] | null = ['example-second-id'];
  const answer = router(config, 'Example role', () => 'example-third-id', () => listed);
  await answer(hello, new AbortController().signal);
  // Before the router list is known, a stored pick waits rather than counting as stale.
  listed = null;
  await answer(hello, new AbortController().signal);
  expect(requests.map(({ model }) => model)).toEqual(['example-primary-id', 'example-primary-id']);
  expect(requests[0]).not.toHaveProperty('fallbacks');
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
  const run = router(config, 'Example role')(hello, new AbortController().signal);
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
  await expect(router(config, 'Example role')(hello, new AbortController().signal, 'example-event')).resolves
    .toMatchObject({ reply: 'Hi', served: 'example-second', fallback: { from: 'example-first', error: 'model_setup' } });
  expect(requests).toEqual(['example-first', 'example-second']);
  expect(error.mock.calls).toEqual([[{ event: 'model_setup_failed', event_id: 'example-event', model: 'example-first', next: true }]]);
  expect(warn).not.toHaveBeenCalled();
  // With no model after it, the setup failure is the outcome, and it is still logged for the operator.
  const alone = loadConfig(configFile(['example-first']));
  requests.length = 0;
  await expect(router(alone, 'Example role')(hello, new AbortController().signal, 'example-event')).rejects.toThrow('model_setup');
  expect(error).toHaveBeenLastCalledWith({ event: 'model_setup_failed', event_id: 'example-event', model: 'example-first', next: false });
  // The first model answering is no fallback.
  vi.stubGlobal('fetch', async (url: string) => url.endsWith('/models') ? Response.json({ data: [] })
    : Response.json({ model: 'example-first', choices: [{ message: { content: 'Hi' } }] }));
  await expect(router(config, 'Example role')(hello, new AbortController().signal)).resolves.toMatchObject({ fallback: null });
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
  await expect(router(config, 'Example role')(hello, new AbortController().signal)).rejects.toThrow('model_invalid');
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
  await expect(router(config, 'Role')(hello, new AbortController().signal, 'example-event', 'UOUTSIDER'))
    .resolves.toMatchObject({ served: 'example-second' });
  expect(requests.map(({ model }) => model)).toEqual(['example-second']);
  expect(warn.mock.calls).toEqual([[{ event: 'model_failed', event_id: 'example-event', model: 'example-first',
    error: 'model_requester_refused', next: true }]]);
  // With no model after it, the refusal is the outcome.
  const alone = loadConfig(configFile(['example-first']));
  await expect(router(alone, 'Role')(hello, new AbortController().signal, 'example-event', 'UOUTSIDER'))
    .rejects.toThrow('model_requester_refused');
});

// A job or a script once ran on the App Home pick because the shared catalog filled its pickable list.
it('pick_reached_scheduled_work: a job or script never reads the pick or the router list', () => {
  const inventory = { pickable: ['example-second-id'] as readonly string[] };
  const scheduled = pickFor(false, () => 'example-second-id', inventory);
  expect(scheduled.pick()).toBeNull();
  expect(scheduled.pickable()).toBeNull();
  const conversation = pickFor(true, () => 'example-second-id', inventory);
  expect(conversation.pick()).toBe('example-second-id');
  expect(conversation.pickable()).toEqual(['example-second-id']);
});

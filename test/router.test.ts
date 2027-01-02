import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { APICallError, RetryError, tool } from 'ai';
import { z } from 'zod';
import type { Toolbox } from '../src/bash.js';
import { loadConfig } from '../src/config.js';
import { classify, ModelError } from '../src/errors.js';
import { Catalog, catalog } from '../src/catalog.js';
import { job } from '../src/job.js';
import { evaluate } from '../src/eval.js';
import { pickFor, router } from '../src/router.js';
import { log, Runtime } from '../src/runtime.js';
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

function configFile(model: string, picker?: { choosers: string[] }) {
  const path = join(dir, 'config.json');
  writeFileSync(path, JSON.stringify({
    workspace: 'TEXAMPLE', app: 'AEXAMPLE', bot_user: 'UBOT', users: ['UREADER'], channels: ['CEXAMPLE'],
    state_path: ':memory:', context_path: 'role.md', context_sha256: '0'.repeat(64),
    router: { base_url: 'https://router.example/v1', key_env: 'EXAMPLE_KEY', model }, model_picker: picker,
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
  const config = loadConfig(configFile('example-primary-id'));
  const state = new State(config);
  try {
    await receive(config, state, vi.fn(), 'example-event');
    await job(config, state, router(config, 'Role'), {
      members: async () => [config.bot_user], post: async () => '2.000',
    }, { name: 'sweep', runId: 'one', channel: 'CEXAMPLE', prompt: 'Hello', timeout_s: 60 }, new AbortController().signal);
    expect(requests.mock.calls.every(([, init]) => !new Headers(init?.headers).has('traceparent'))).toBe(true);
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
    const config = loadConfig(configFile(` ${id} `));
    await router(config, 'Example role')(...hello());
  }
  expect(requests.map(({ model }) => model)).toEqual(['example-first-id', 'example-updated-id']);
});

it('bad_config_refuses_once_with_reason', async () => {
  const error = vi.spyOn(log, 'error').mockImplementation(() => log);
  const { argv, exitCode } = process;
  process.argv = ['node', 'cli.js', 'serve', '--config', configFile('')];
  try {
    await import('../src/cli.js');
    expect(process.exitCode).toBe(1);
    expect(error).toHaveBeenCalledExactlyOnceWith({ event: 'command_failed', error: 'invalid_config', fields: ['router.model'] });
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
      router: { base_url, key_env: 'EXAMPLE_KEY', model: 'example-model' },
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
  const config = loadConfig(configFile('example-primary-id'));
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

it('router failures log only their diagnosis and retry and notify by error class', async () => {
  vi.stubGlobal('fetch', async (url: string) => url.endsWith('/models') ? Response.json({ data: [] })
    : Response.json({ error: { message: 'Echo: test-key Hello' } }, { status: 500 }));
  const output = (['debug', 'info', 'warn', 'error', 'log'] as const)
    .map((level) => vi.spyOn(console, level).mockImplementation(() => {}));
  const config = loadConfig(configFile('example-primary-id'));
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

    vi.spyOn(log, 'warn').mockImplementation(() => log);
    vi.spyOn(log, 'error').mockImplementation(() => log);
    for (const [index, [status, error, calls, notice, message = 'x']] of ([
      [500, 'model_down', 2, 'is not reachable. Please try again in a few minutes.'],
      [400, 'model_invalid', 1, 'did not accept this request. Please ask in a new thread.'],
      [401, 'model_setup', 1, 'is not set up correctly.'],
      [422, 'model_credit', 1, 'is out of credit. Top it up, or pick another model in my Home tab.'],
      [400, 'model_invalid', 1, 'did not accept this request. Please ask in a new thread.', 'Your CREDIT balance is too low to access the Anthropic API'],
    ] as const).entries()) {
      let requests = 0;
      vi.stubGlobal('fetch', async (url: string) => {
        if (url.endsWith('/models')) return Response.json({ data: [] });
        requests += 1;
        return Response.json({ error: { message, type: 'budget_exceeded' } }, { status });
      });
      const send = vi.fn<(event: unknown, text: string) => Promise<void>>(async () => {});
      await expect(receive(config, state, send, `example-event-${index}`)).resolves.toMatchObject({ status: 'failed', error });
      expect(requests).toBe(calls);
      expect(send.mock.calls.map(([, text]) => text)).toEqual(['Got it. I am working on it and will reply here.', 'example-primary-id ' + notice]);
    }
    // A retry that succeeds is the reply; the person never sees the notice.
    let requests = 0;
    vi.stubGlobal('fetch', async (url: string) => {
      if (url.endsWith('/models')) return Response.json({ data: [] });
      return ++requests === 1 ? Response.json({ error: { message: 'x' } }, { status: 500 })
        : Response.json({ model: 'served', choices: [{ message: { content: 'Hi' } }] });
    });
    const send = vi.fn<(event: unknown, text: string) => Promise<void>>(async () => {});
    expect(await receive(config, state, send, 'example-event-retry')).toMatchObject({ status: 'delivered' });
    expect(send.mock.calls.map(([, text]) => text)).toEqual(['Got it. I am working on it and will reply here.', 'Hi']);
  } finally {
    state.close();
  }
});

it.each([
  ['retry', '', 'is not reachable. Please try again in a few minutes.'],
  ['limit', '60', 'is at its limit. It works again at the earliest at <!date^1798761660^'],
  ['limit', 'Fri, 01 Jan 2027 00:01:00 GMT', 'is at its limit. It works again at the earliest at <!date^1798761660^'],
  ['limit', 'Thu, 31 Dec 2026 23:59:00 GMT', 'is at its limit. The reset time is unknown.'],
  ['limit', 'bad date', 'is at its limit. The reset time is unknown.'],
  ['insufficient_quota', '60', 'is out of credit. Top it up, or pick another model in my Home tab.'],
  ['empty', '', 'gave an empty or unusable answer.'],
  ['unattributed', '', 'gave an empty or unusable answer.'],
])('a picked model is replaced without a word on %s (%s)', async (code, after, reason) => {
  const config = loadConfig(configFile('a', { choosers: ['UREADER'] }));
  const state = new State(config);
  const requests: string[] = [];
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2027-01-01T00:00:00Z'));
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/models')) return Response.json({ data: [{ id: 'b', mode: 'chat' }] });
    requests.push(JSON.parse(String(init.body)).model);
    if (code === 'retry') return Response.json({ error: { message: 'private' } }, { status: 503 });
    if (after) return Response.json({ error: { message: 'private', code } }, { status: 429, headers: { 'retry-after': after } });
    return Response.json({ model: code === 'empty' ? 'b' : undefined,
      choices: [{ message: { content: code === 'empty' ? '  ' : 'private' } }] });
  });
  try {
    const send = vi.fn();
    const answer = router(config, 'Role', () => requests.length ? 'a' : 'b', () => ['a', 'b']);
    await new Runtime(config, state, answer, send, async () => []).receive({
      event_id: 'picked', team_id: config.workspace, api_app_id: config.app,
      event: { type: 'message', channel_type: 'im', user: 'UREADER', text: 'Hello', channel: 'DREADER', ts: '1.000' },
    }, new AbortController().signal);
    expect(requests).toEqual(code === 'retry' ? ['b', 'b'] : ['b']);
    expect(send).toHaveBeenCalledTimes(1);
    const text = send.mock.calls[0]![1];
    expect(text).not.toMatch(/private|\n/);
    if (reason.includes('<!date')) {
      expect(text).toContain('b ' + reason);
      expect(send.mock.calls[0]![2]).toBe(true);
    } else expect(text).toBe('b ' + reason);
  } finally {
    state.close();
  }
});

it('credential_read_from_a_named_file_never_needs_the_environment', async () => {
  vi.stubEnv('EXAMPLE_KEY', undefined);
  const config = loadConfig(configFile('example-model'));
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

it('the shared notes go as their own system message after the role, read again for each request', async () => {
  const requests = mockRouter();
  const config = loadConfig(configFile('example-primary-id'));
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

it('a pick the router no longer lists restores the configured model', async () => {
  const requests = mockRouter();
  const warn = vi.spyOn(log, 'warn').mockImplementation(() => log);
  const config = loadConfig(configFile('example-primary-id', { choosers: ['UREADER'] }));
  const state = new State(config);
  state.setPick('example-third-id', 'UREADER', 'then');
  let listed: string[] | null = null;
  const answer = router(config, 'Example role', (ids) => state.getPick(ids)?.model ?? null, () => listed);
  try {
    await answer(...hello());
    expect(state.getPick()?.model).toBe('example-third-id');
    listed = ['example-third-id'];
    await answer(...hello());
    expect(warn).not.toHaveBeenCalled();
    listed = ['example-second-id'];
    await answer(...hello());
    expect(state.getPick()).toBeNull();
    await answer(...hello());
    expect(requests.map(({ model }) => model)).toEqual([
      'example-primary-id', 'example-third-id', 'example-primary-id', 'example-primary-id',
    ]);
    for (const request of requests) expect(request).not.toHaveProperty('fallbacks');
    expect(warn).toHaveBeenCalledExactlyOnceWith({ event: 'model_pick_cleared', model: 'example-third-id' });
  } finally {
    state.close();
  }
});

it('before the first pick the router asks the configured model', async () => {
  const requests = mockRouter();
  const config = loadConfig(configFile('example-primary-id', { choosers: ['UREADER'] }));
  const state = new State(config);
  try {
    await router(config, 'Example role', (ids) => state.getPick(ids)?.model ?? null, () => ['example-second-id'])(...hello());
    expect(requests.map(({ model }) => model)).toEqual([config.router.model]);
  } finally {
    state.close();
  }
});

it('the picker requests names for this key and keeps the last good list', async () => {
  const config = loadConfig(configFile('example-primary-id', { choosers: ['UREADER'] }));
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

  // The named list (with anthropic-version) once came without `mode`, so a picker hid every plan model from the router.
  let named: unknown = [{ id: 'example-plan', display_name: 'Example (plan)', description: 'example-5.6' },
    { id: 'example-api', display_name: 'Example (API)', description: 'example-5.6' }];
  let modes: unknown = [{ id: 'example-plan', mode: 'claude-plan' }, { id: 'example-api', mode: 'chat' }];
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) =>
    Response.json({ data: new Headers(init.headers).has('anthropic-version') ? named : modes }));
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
  // Only the API model has a mode in the named list.
  named = [{ id: 'example-plan', display_name: 'Example (plan)', description: 'example-5.6' },
    { id: 'example-api', mode: 'chat', display_name: 'Example (API)', description: 'example-5.6' }];
  modes = [{ id: 'example-plan', mode: 'claude-plan' }, { id: 'example-api' }];
  await models.refresh(signal);
  expect([models.kind('example-plan'), models.kind('example-api'), models.kind('example-unlisted')]).toEqual(['plan', 'api', null]);
});

// Only claude-plan counted as a plan, so a ChatGPT plan model went to the API path, which the router refuses.
it.each(['claude-plan', 'chatgpt-plan'])('plan_mode_sent_as_api: mode %s starts the plan connector', async (mode) => {
  vi.stubGlobal('fetch', async () => Response.json({ data: [{ id: 'example-plan', mode }, { id: 'example-api', mode: 'chat' }] }));
  const models = catalog(loadConfig(configFile('example-primary-id', { choosers: ['UREADER'] })), true);
  await models.refresh(new AbortController().signal);
  expect([models.kind('example-plan'), models.kind('example-api')]).toEqual(['plan', 'api']);
});

// A failed model list once ended every job and script turn, although their configured models need no list.
it('catalog_failure_blocked_scheduled_work: API models still answer, and an unclassified model is refused to outsiders', async () => {
  const config = loadConfig(configFile('example-first'));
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

  // `eval --models` once stopped when /models was unavailable, although API models need no list.
  vi.spyOn(log, 'info').mockImplementation(() => log);
  const questions = join(dir, 'questions.json');
  const results = join(dir, 'results.json');
  writeFileSync(questions, JSON.stringify([{ id: 'q1', question: 'Ready?', check: { exact: 'Hi' } }]));
  await evaluate(config, 'Role', undefined, questions, results, ['example-first']);
  const table = JSON.parse(readFileSync(results, 'utf8'));
  expect(table.results[0]).not.toHaveProperty('reply');
  expect(table.summary).toEqual([
    { model: 'example-first', asked: 1, judged: 1, passed: 1, errors: 0, seconds: expect.any(Number) }]);
});

it('eval keeps only final replies, leaves unchecked questions unjudged and checks before truncating', async () => {
  const questions = join(dir, 'questions.json');
  const results = join(dir, 'results.json');
  const source = '[source](https://example.com/report)';
  const long = 'x'.repeat(20_000);
  writeFileSync(questions, JSON.stringify([{ id: 'read', question: 'Explain' },
    { id: 'long', question: 'Detail', check: { regex: 'end$' } },
    { id: 'down', question: 'Ready?', check: { exact: 'yes' } },
    { id: 'empty', question: 'Anything?' }]));
  const answers = [source, long + 'end', null, ' '];
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.endsWith('/models')) return Response.json({ data: [{ id: 'example-first' }] });
    const content = answers.shift();
    if (content === null) return Response.json({ error: { message: 'down' } }, { status: 503 });
    return Response.json({ model: 'example-first', choices: [{ message: { reasoning_content: 'working', content } }] });
  });
  await evaluate(loadConfig(configFile('example-first')), 'Role', undefined, questions, results, ['example-first'], true);
  const table = JSON.parse(readFileSync(results, 'utf8'));
  expect(table.results).toMatchObject([
    { id: 'read', pass: null, reply: source, error: null },
    { id: 'long', pass: true, reply: long, error: null },
    { id: 'down', pass: false, reply: null, error: 'model_down' },
    { id: 'empty', pass: null, reply: null, error: 'incomplete_router_response' },
  ]);
  expect(table.summary).toMatchObject([{ asked: 4, judged: 2, passed: 1, errors: 2 }]);
});

// A broken sign-in was only a log line while the next model answered, so no check turned red (decision 0030: alert).
it('a setup failure stays in the catalog until the model gives a complete answer', async () => {
  const config = loadConfig(configFile('example-first'));
  const inventory = catalog(config);
  const requests: string[] = [];
  let first = 401;
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/models')) return Response.json({ data: [] });
    const model = String(JSON.parse(String(init.body)).model);
    requests.push(model);
    return model === 'example-first' && first !== 200 ? Response.json({ error: { message: 'bad key test-key' } }, { status: first })
      : Response.json({ model, choices: [{ message: { content: 'Hi' } }] });
  });
  const error = vi.spyOn(log, 'error').mockImplementation(() => log);
  const warn = vi.spyOn(log, 'warn').mockImplementation(() => log);
  const ask = router(config, 'Role', undefined, undefined, undefined, undefined, inventory);
  expect(inventory.setupFailed).toEqual([]);
  await expect(ask(...hello(), 'example-event')).rejects.toThrow('model_setup');
  expect(requests).toEqual(['example-first']);
  expect(error.mock.calls).toEqual([[{ event: 'model_setup_failed', event_id: 'example-event', model: 'example-first' }]]);
  expect(warn).not.toHaveBeenCalled();
  expect(inventory.setupFailed).toEqual(['example-first']);
  // Another class of failure neither lists nor clears it.
  first = 503;
  await expect(ask(...hello())).rejects.toThrow('model_down');
  expect(inventory.setupFailed).toEqual(['example-first']);
  // An empty reply from it is no proof that its setup works again.
  first = 200;
  vi.stubGlobal('fetch', async (url: string) => url.endsWith('/models') ? Response.json({ data: [] })
    : Response.json({ model: 'example-first', choices: [{ message: { content: '  ' } }] }));
  await expect(ask(...hello())).rejects.toThrow('incomplete_router_response');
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
  await expect(ask(...hello())).rejects.toThrow('model_down');
  expect(inventory.setupFailed).toEqual([]);
  // Several are listed in sorted order.
  inventory.setup('example-second', false);
  inventory.setup('example-first', false);
  expect(inventory.setupFailed).toEqual(['example-first', 'example-second']);
});

it('HTTP errors stop at the selected model even with a misleading budget type', async () => {
  const config = loadConfig(configFile('example-first'));
  const warn = vi.spyOn(log, 'warn').mockImplementation(() => log);
  const error = vi.spyOn(log, 'error').mockImplementation(() => log);
  for (const [status, code, type] of [
    [400, 'model_invalid'], [400, 'model_invalid', 'budget_exceeded'], [401, 'model_setup', 'budget_exceeded'],
    [429, 'model_limit'], [402, 'model_credit'], [422, 'model_credit', 'budget_exceeded'],
    [500, 'model_down'], [502, 'model_down'], [503, 'model_down'], [504, 'model_down'],
  ] as const) {
    warn.mockClear();
    error.mockClear();
    const requests: Array<Record<string, unknown>> = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (url.endsWith('/models')) return Response.json({ data: [] });
      requests.push(JSON.parse(String(init.body)));
      return requests.length === 1 ? Response.json({ error: { message: 'upstream detail', type } }, { status })
        : Response.json({ model: 'example-second', choices: [{ message: { content: 'Hi' } }] });
    });
    const run = router(config, 'Role')(...hello(), 'example-event');
    await expect(run).rejects.toThrow(code);
    const fields = { event_id: 'example-event', model: 'example-first' };
    expect(error.mock.calls).toEqual(code === 'model_setup' ? [[{ event: 'model_setup_failed', ...fields }]] : []);
    expect(warn.mock.calls).toEqual(code === 'model_credit' ? [[{ event: 'model_failed', ...fields, error: code }]] : []);
    expect(requests.map(({ model, fallbacks }) => [model, fallbacks])).toEqual([['example-first', undefined]]);
  }
});

// A job or a script once ran on the App Home pick because the shared catalog filled its pickable list.
it('pick_reached_scheduled_work: a job or script never reads the pick or the router list', async () => {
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

  const config = loadConfig(configFile('example-plan', { choosers: ['UREADER'] }));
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
  const warn = vi.spyOn(log, 'warn').mockImplementation(() => log);
  // The router as a job, a lead run or the wiki builds it: its own catalog, with the picker configured.
  await expect(router(config, 'Role')(...hello(), 'example-job', 'UOUTSIDER'))
    .rejects.toThrow('model_requester_refused');
  expect(reads).toEqual([false]);
  expect(requests).toEqual([]);
  expect(warn).not.toHaveBeenCalled();
  await catalog(config, true).refresh(new AbortController().signal);
  expect(reads).toEqual([false, false, true]);
  const alone = loadConfig(configFile('example-plan'));
  await expect(router(alone, 'Role')(...hello(), 'example-event', 'UOUTSIDER')).rejects.toThrow('model_requester_refused');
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
  const config = loadConfig(configFile('example-first'));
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

function receive(config: ReturnType<typeof loadConfig>, state: State, send: (event: unknown, text: string) => Promise<void>, id: string) {
  return new Runtime(config, state, router(config, 'Role'), send, async () => [], undefined, true).receive({
    event_id: id, team_id: config.workspace, api_app_id: config.app,
    event: { type: 'message', channel_type: 'im', user: 'UREADER', text: 'Hello', channel: 'DREADER', ts: '1.000' },
  }, new AbortController().signal);
}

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
  const lead = 'example-first';
  const config = loadConfig(configFile('example-second'));
  const requests: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/models')) return Response.json({ data: [] });
    const model = String(JSON.parse(String(init.body)).model);
    requests.push(model);
    if (requests.length === 1) return toolCall(model);
    if (requests.length <= 3) return Response.json({ error: { message: 'down' } }, { status: 503 });
    return Response.json({ model, choices: [{ message: { content: 'Hi' } }] });
  });
  const { toolbox, ran } = countingToolbox(2);
  const [turns, signal] = hello();
  vi.useFakeTimers();
  try {
    const run = router(config, 'Role', undefined, undefined, toolbox)(turns, signal, ['lead', 'track'],
      undefined, undefined, lead);
    await vi.advanceTimersByTimeAsync(6000);
    await expect(run).resolves.toMatchObject({ reply: 'Hi', steps: 2 });
    expect(ran).toEqual(['x']);
    expect(requests).toEqual(Array(4).fill(lead));
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  [503, 'model_down', 8], [429, 'model_limit', 2],
] as const)('a lead stops on the selected model after retries ending in HTTP %i', async (status, error, calls) => {
  const lead = 'example-first';
  const config = loadConfig(configFile('example-second'));
  const requests: string[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/models')) return Response.json({ data: [] });
    const model = String(JSON.parse(String(init.body)).model);
    requests.push(model);
    if (model === lead) return Response.json({ error: { message: 'failed' } }, { status: requests.length === 1 ? 503 : status });
    return Response.json({ model, choices: [{ message: { content: 'Hi' } }] });
  });
  vi.spyOn(log, 'warn').mockImplementation(() => log);
  const { toolbox } = countingToolbox(2);
  const [turns, signal] = hello();
  vi.useFakeTimers();
  try {
    const run = router(config, 'Role', undefined, undefined, toolbox)(turns, signal, ['lead', 'track'],
      undefined, undefined, lead);
    const result = expect(run).rejects.toMatchObject({ attempt: { model: lead, error, requests: 1 } });
    await vi.advanceTimersByTimeAsync(254_000);
    await result;
    expect(requests).toEqual(Array(calls).fill(lead));
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  [429, 'model_limit'], [402, 'model_credit'], [503, 'model_down'], [401, 'model_setup'], [400, 'model_invalid'],
] as const)('retry_error_lost_its_class: the final HTTP %i determines the failure', (statusCode, code) => {
  const last = new APICallError({ message: 'failed', url: 'https://example.com', requestBodyValues: {}, statusCode });
  expect(classify(new RetryError({ message: 'failed', reason: 'maxRetriesExceeded', errors: [new Error(), last] })))
    .toBe(code);
});

it('a failure after tools cannot repeat their effects on a retry', async () => {
  const config = loadConfig(configFile('example-first'));
  for (const known of [true, false]) {
    const requests: string[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (url.endsWith('/models')) return Response.json({ data: [] });
      const model = String(JSON.parse(String(init.body)).model);
      requests.push(model);
      if (requests.length > 1) return Response.json({ error: { message: 'x' } }, { status: 503 });
      if (known) return toolCall(model);
      return Response.json({ model, choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: null,
        tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'unknown', arguments: '{}' } }] } }] });
    });
    vi.spyOn(log, 'warn').mockImplementation(() => log);
    const { toolbox, ran } = countingToolbox(known ? 5 : 2);
    const failed = await router(config, 'Role', undefined, undefined, toolbox)(...hello())
      .catch((error: unknown) => error);
    expect(failed).toBeInstanceOf(ModelError);
    expect(failed).toMatchObject({ message: 'model_down', retry: false,
      attempt: { model: 'example-first', error: 'model_down', requests: 2 } });
    expect(requests).toEqual(['example-first', 'example-first']);
    expect(ran).toEqual(known ? ['x'] : []);
  }
});

// OpenAI refuses tools with reasoning on chat completions; the router lists such a model with mode `responses`.
it('responses_model_sent_to_chat_completions: a responses-mode model runs its tool steps over /responses with store off', async () => {
  const config = loadConfig(configFile('example-responses'));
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

// Runs one reply whose second request gets `status`. Its one tool call has the argument "x" and the result "done".
async function traced(status: number, model = 'example-first', stop?: AbortController) {
  const traces_path = join(dir, 'traces');
  const config = { ...loadConfig(configFile(model)), traces_path };
  const headers: (string | null)[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/models')) return Response.json({ data: [] });
    headers.push(new Headers(init.headers).get('traceparent'));
    if (headers.length === 1) return toolCall(model);
    stop?.abort();
    if (status !== 200) return Response.json({ error: { message: 'private refusal' } }, { status });
    return Response.json({ model, choices: [{ message: { content: 'Hi test-key' } }] });
  });
  vi.spyOn(log, 'warn').mockImplementation(() => {});
  vi.spyOn(log, 'error').mockImplementation(() => {});
  const [turns, signal] = hello();
  const reply = await router(config, 'Role', undefined, undefined, countingToolbox(5).toolbox)(
    turns, stop?.signal ?? signal, ['reply', '1.000'], 'EvTrace').catch((error: unknown) => error);
  const read = () => {
    const [name, ...others] = readdirSync(traces_path);
    expect(others).toEqual([]);
    const text = gunzipSync(readFileSync(join(traces_path, name!))).toString();
    const lines = text.trim().split('\n').map((line) => JSON.parse(line));
    const spans = lines.map((line) => ({ ...line.scopeSpans[0].spans[0], ...Object.fromEntries(
      line.scopeSpans[0].spans[0].attributes.map((one: { key: string; value: object }) => [one.key, Object.values(one.value)[0]])) }));
    return { name, text, lines, spans };
  };
  return { reply, headers, read };
}

it('a reply leaves no trace, or one whose spans and requests do not share an id', async () => {
  mkdirSync(join(dir, 'traces'));
  const { reply, headers, read } = await traced(200);
  expect(reply).toMatchObject({ reply: 'Hi test-key' });
  const { name, text, lines, spans } = read();
  const [root, ...children] = spans;
  expect(name).toBe(`trace-${root.traceId}.jsonl.gz`);
  expect(root.traceId).toMatch(/^[0-9a-f]{32}$/);
  expect(lines[0].schemaUrl).toMatch(/^https:\/\/opentelemetry\.io\/schemas\/1\.\d+\.0$/);
  expect(root).toMatchObject({ name: 'invoke_agent', 'agens.part': 'reply', 'agens.task': '1.000', 'agens.event': 'EvTrace',
    'agens.status': 'ended', 'gen_ai.request.model': 'example-first' });
  expect(children.map((span) => span.name).sort()).toEqual(['chat', 'chat', 'execute_tool']);
  for (const span of children) expect(span).toMatchObject({ traceId: root.traceId, parentSpanId: root.spanId });
  expect(headers).toEqual(Array(2).fill(`00-${root.traceId}-${root.spanId}-01`));
  expect(children.find((span) => span.name === 'execute_tool')).toMatchObject({ 'gen_ai.tool.name': 'bash',
    'gen_ai.tool.call.arguments': '{"command":"x"}', 'gen_ai.tool.call.result': 'done' });
  expect(text).toContain('Hi ***');
  expect(text).not.toContain('test-key');
});

it('the trace of a failed reply keeps a tool result that the router never scanned', async () => {
  mkdirSync(join(dir, 'traces'));
  const { reply, read } = await traced(401);
  expect(reply).toBeInstanceOf(ModelError);
  const { text, spans } = read();
  expect(spans[0]).toMatchObject({ 'agens.status': 'failed', 'error.type': 'model_setup' });
  expect(text).toContain('Hello');
  expect(text).not.toMatch(/done|call\.result|private refusal/);
});

it.each([undefined, new AbortController()])(
  'a request that the secret scan refused leaves its text, or that of the run before it, in the trace', async (stop) => {
  mkdirSync(join(dir, 'traces'));
  const { read } = await traced(400, 'example-first', stop);
  const { text, spans } = read();
  expect(spans.map((span) => span.name)).toEqual(['invoke_agent', 'execute_tool', 'chat']);
  expect(spans[0]).toMatchObject({ 'error.type': stop ? 'stopped' : 'model_invalid', 'gen_ai.request.model': 'example-first' });
  expect(spans[1]).toMatchObject({ 'gen_ai.tool.name': 'bash' });
  expect(text).not.toMatch(/Hello|Role|command|done|messages|arguments|private refusal/);
});

it('a trace that cannot be written changes the answer or logs more than the event', async () => {
  const { reply } = await traced(200);
  expect(reply).toMatchObject({ reply: 'Hi test-key' });
  expect(log.warn).toHaveBeenCalledExactlyOnceWith({ event: 'trace_unwritten', event_id: 'EvTrace' });
});

it('the sandbox can read the traces, or the wiki deletes or publishes them', () => {
  const path = configFile('example-first');
  const base = JSON.parse(readFileSync(path, 'utf8'));
  const load = (traces_path: string, read_paths?: string[], more?: object) => {
    const wiki = more && { inbox_path: join(dir, 'inbox'), prompt_path: path, prompt_sha256: '0'.repeat(64), author: 'gen',
      secret_scan_config: path, ...more };
    writeFileSync(path, JSON.stringify({ ...base, traces_path, wiki, bash: { workdir: join(dir, 'work'), read_paths } }));
    return loadConfig(path).traces_path;
  };
  expect(load(join(dir, 'traces'))).toBe(join(dir, 'traces'));
  expect(() => load(join(dir, 'work', 'traces'))).toThrow('invalid_config');
  expect(() => load(join(dir, 'shared', 'traces'), [join(dir, 'shared')])).toThrow('invalid_config');
  expect(() => load('traces')).toThrow('invalid_config');
  // Neither folder exists, and one is named through a link to the folder that both are in.
  symlinkSync(dir, join(dir, 'alias'));
  expect(() => load(join(dir, 'alias', 'work', 'traces'))).toThrow('invalid_config');
  expect(() => load(join(dir, 'traces'), [], { repo_path: join(dir, 'wiki') })).not.toThrow();
  expect(() => load(join(dir, 'wiki', 'traces'), [], { repo_path: join(dir, 'wiki') })).toThrow('invalid_config');
});

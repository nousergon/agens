import https from 'node:https';
import { createServer } from 'node:net';
import { inspect } from 'node:util';
import { afterEach, expect, it, vi } from 'vitest';
import type { Config } from '../src/config.js';
import { failure } from '../src/errors.js';
import { log, Runtime } from '../src/runtime.js';
import { slack } from '../src/slack.js';
import { State } from '../src/state.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it('slack start failure never logs the token', async () => {
  const token = 'xoxb-synthetic-token-never-logged';
  vi.stubEnv('EXAMPLE_BOT_TOKEN', token);
  vi.stubEnv('EXAMPLE_APP_TOKEN', 'xapp-synthetic-token-never-logged');
  const config: Config = {
    workspace: 'TEXAMPLE', app: 'AEXAMPLE', bot_user: 'UBOT', users: ['UREADER'], channels: ['CEXAMPLE'],
    state_path: ':memory:', context_path: 'role.md', context_sha256: 'unused',
    router: { base_url: 'https://router.example/v1', models: ['example-model'], key_env: 'EXAMPLE_KEY' },
    slack: { bot_token_env: 'EXAMPLE_BOT_TOKEN', app_token_env: 'EXAMPLE_APP_TOKEN' },
  };
  // Slack is unreachable: every request goes to a closed local port.
  const closed = createServer();
  await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
  const { port } = closed.address() as { port: number };
  await new Promise((resolve) => closed.close(resolve));
  const request = https.request.bind(https);
  vi.spyOn(https, 'request').mockImplementation(((options: https.RequestOptions, callback?: () => void) =>
    request({ ...options, host: '127.0.0.1', hostname: '127.0.0.1', port, agent: false }, callback)) as never);

  const captured: unknown[] = [];
  const capture = (...args: unknown[]) => { captured.push(args); return true; };
  for (const stream of [process.stdout, process.stderr]) vi.spyOn(stream, 'write').mockImplementation(capture);
  for (const level of ['error', 'warn', 'info'] as const) vi.spyOn(log, level).mockImplementation(capture);
  const unhandled = (error: unknown) => captured.push(error);
  process.on('unhandledRejection', unhandled);
  const state = new State(config);
  try {
    const transport = slack(config);
    const error: unknown = await transport.start(new Runtime(config, state, vi.fn(), transport.send)).catch((e) => e);
    captured.push(error);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(failure(error)).toEqual({ error: 'slack_start_failed', code: 'slack_webapi_request_error', status: undefined });
    expect(inspect(captured, { depth: Infinity, showHidden: true })).not.toContain(token);
  } finally {
    process.off('unhandledRejection', unhandled);
    state.close();
  }
});

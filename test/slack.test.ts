import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http, { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import { inspect } from 'node:util';
import { afterEach, expect, it, vi } from 'vitest';
import type { Config } from '../src/config.js';
import { failure } from '../src/errors.js';
import { Catalog } from '../src/router.js';
import { Runtime } from '../src/runtime.js';
import { slack } from '../src/slack.js';
import { State } from '../src/state.js';

const token = 'synthetic-bot-token-never-logged';
const appToken = 'synthetic-app-token-never-logged';
const routerKey = 'synthetic-router-key-never-logged';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

// Run the CLI from source in its own process, sending every HTTPS request to the local endpoint.
const hooks = `
import http from 'node:http';
import https from 'node:https';
import { registerHooks } from 'node:module';
registerHooks({ resolve: (specifier, context, next) => next(context.parentURL?.endsWith('.ts') &&
  specifier.startsWith('.') ? specifier.replace(/\\.js$/, '.ts') : specifier, context) });
https.request = (options, callback) => http.request({ ...options, protocol: 'http:', host: '127.0.0.1',
  hostname: '127.0.0.1', port: Number(process.env.EXAMPLE_SLACK_PORT), agent: false }, callback);
`;

// 'reset' resets every connection. 'drop' connects Socket Mode, drops the connection, then refuses the token.
async function endpoint(mode: 'reset' | 'drop'): Promise<{ port: number; close: () => Promise<void> }> {
  let opened = false;
  let port = 0;
  const server: Server = createServer((request: IncomingMessage, response: ServerResponse) => {
    request.resume();
    const json = (body: object) => response.writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify(body));
    if (mode === 'reset') return request.socket.destroy();
    if (request.url === '/api/auth.test') return json({ ok: true, user_id: 'UBOT', bot_id: 'BBOT' });
    if (request.url === '/api/apps.connections.open' && !opened) {
      opened = true;
      return json({ ok: true, url: `ws://127.0.0.1:${port}/link` });
    }
    return json({ ok: false, error: 'invalid_auth' });
  });
  server.on('upgrade', (request: IncomingMessage, socket: Duplex) => {
    const accept = createHash('sha1').update(`${String(request.headers['sec-websocket-key'])}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const hello = Buffer.from(JSON.stringify({ type: 'hello', num_connections: 1 }));
    socket.end(Buffer.concat([Buffer.from([0x81, hello.length]), hello]));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as { port: number }).port;
  const close = () => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return { port, close };
}

function config(dir: string, port: number) {
  const role = 'Example role\n';
  writeFileSync(join(dir, 'role.md'), role);
  return {
    workspace: 'TEXAMPLE', app: 'AEXAMPLE', bot_user: 'UBOT', users: ['UREADER'], channels: [],
    context_path: join(dir, 'role.md'), context_sha256: createHash('sha256').update(role).digest('hex'),
    state_path: ':memory:',
    router: { base_url: `http://127.0.0.1:${port}/v1`, key_env: 'EXAMPLE_KEY', models: ['example-model'] },
    slack: { bot_token_env: 'EXAMPLE_BOT_TOKEN', app_token_env: 'EXAMPLE_APP_TOKEN' },
  } satisfies Config;
}

async function serve(mode: 'reset' | 'drop', dir: string) {
  const { port, close } = await endpoint(mode);
  writeFileSync(join(dir, 'hooks.mjs'), hooks);
  writeFileSync(join(dir, 'config.json'), JSON.stringify(config(dir, port)));
  const stryker = (globalThis as { __stryker__?: { activeMutant?: string } }).__stryker__;
  const child = spawn(process.execPath, ['--experimental-transform-types', '--no-warnings', '--import',
    join(dir, 'hooks.mjs'), 'src/cli.ts', 'serve', '--config', join(dir, 'config.json')], {
    timeout: 20_000, killSignal: 'SIGKILL',
    // A non-default rejection mode must not bypass the fatal handler.
    env: { PATH: process.env.PATH, NODE_OPTIONS: '--unhandled-rejections=warn', EXAMPLE_KEY: routerKey, EXAMPLE_BOT_TOKEN: token,
      EXAMPLE_APP_TOKEN: appToken, EXAMPLE_SLACK_PORT: String(port),
      // Mutation testing reaches the child through the variable its instrumented code reads.
      ...(stryker?.activeMutant === undefined ? {} : { __STRYKER_ACTIVE_MUTANT__: stryker.activeMutant }) },
  });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  try {
    const code = await new Promise((resolve) => child.on('close', resolve));
    return { code, output };
  } finally {
    child.kill('SIGKILL');
    await close();
  }
}

it('a failed Slack call surfaces only a fixed code and its diagnosis', async () => {
  const { port, close } = await endpoint('reset');
  vi.stubEnv('EXAMPLE_BOT_TOKEN', token);
  vi.stubEnv('EXAMPLE_APP_TOKEN', appToken);
  vi.spyOn(https, 'request').mockImplementation(((options: https.RequestOptions, callback?: () => void) =>
    http.request({ ...options, protocol: 'http:', host: '127.0.0.1', hostname: '127.0.0.1', port, agent: false },
      callback)) as never);
  const dir = mkdtempSync(join(tmpdir(), 'agens-slack-'));
  const settings = config(dir, port);
  const state = new State(settings);
  try {
    const transport = slack(settings, state, new Catalog(async () => []));
    const sent: unknown = await transport.send({ event_id: 'example-event', kind: 'dm', text: 'Hello',
      channel: 'DREADER', thread: '1.000' }, 'Hello back.').catch((error: unknown) => error);
    const started: unknown = await transport.start(new Runtime(settings, state, vi.fn(), transport.send))
      .catch((error: unknown) => error);
    const diagnosis = { name: 'Error', code: 'slack_webapi_request_error' };
    expect(failure(sent)).toStrictEqual({ error: 'slack_send_failed', ...diagnosis });
    expect(failure(started)).toStrictEqual({ error: 'slack_start_failed', ...diagnosis });
    expect(inspect([sent, started], { depth: Infinity, showHidden: true })).not.toMatch(/never-logged/);
  } finally {
    state.close();
    await close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('slack failures at start or after connecting never log a credential', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agens-slack-'));
  try {
    const start = await serve('reset', dir);
    const drop = await serve('drop', dir);
    for (const { output } of [start, drop]) expect(output).not.toMatch(/never-logged/);
    const lines = (output: string) => output.trim().split('\n').map((line) => JSON.parse(line) as unknown);
    expect(start.code).toBe(1);
    expect(lines(start.output)).toEqual([expect.objectContaining({ event: 'command_failed',
      error: 'slack_start_failed', name: 'Error', code: 'slack_webapi_request_error' })]);
    expect(drop.code).toBe(1);
    expect(lines(drop.output)).toEqual([
      expect.objectContaining({ event: 'socket_mode_started' }),
      expect.objectContaining({ event: 'slack_sdk_error' }),
      expect.objectContaining({ event: 'uncaught_exception', origin: 'unhandledRejection', error: 'unexpected_error',
        name: 'Error', code: 'slack_webapi_platform_error', platform: 'invalid_auth' })]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

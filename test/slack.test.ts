import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';

const token = 'synthetic-bot-token-never-logged';
const appToken = 'synthetic-app-token-never-logged';

// Run the CLI from source in its own process. Every HTTPS request goes to the local endpoint.
const hooks = `
import http from 'node:http';
import https from 'node:https';
import { registerHooks } from 'node:module';
registerHooks({ resolve: (specifier, context, next) => next(context.parentURL?.endsWith('.ts') &&
  specifier.startsWith('.') ? specifier.replace(/\\.js$/, '.ts') : specifier, context) });
https.request = (options, callback) => http.request({ ...options, protocol: 'http:', host: '127.0.0.1',
  hostname: '127.0.0.1', port: Number(process.env.EXAMPLE_SLACK_PORT), agent: false }, callback);
`;

// 'start' resets every connection. 'drop' connects Socket Mode, drops the connection, then refuses the token.
function endpoint(mode: 'start' | 'drop') {
  let opened = false;
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    request.resume();
    const json = (body: object) => response.writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify(body));
    if (mode === 'drop' && request.url === '/api/auth.test') return json({ ok: true, user_id: 'UBOT', bot_id: 'BBOT' });
    if (mode === 'drop' && request.url === '/api/apps.connections.open' && !opened) {
      opened = true;
      const { port } = server.address() as { port: number };
      return json({ ok: true, url: `ws://127.0.0.1:${port}/link` });
    }
    if (mode === 'drop') return json({ ok: false, error: 'invalid_auth' });
    request.socket.destroy();
  });
  server.on('upgrade', (request: IncomingMessage, socket: Duplex) => {
    const accept = createHash('sha1').update(`${String(request.headers['sec-websocket-key'])}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const hello = Buffer.from(JSON.stringify({ type: 'hello', num_connections: 1 }));
    socket.end(Buffer.concat([Buffer.from([0x81, hello.length]), hello]));
  });
  return server;
}

async function serve(mode: 'start' | 'drop', dir: string) {
  const server = endpoint(mode);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  const role = 'Example role\n';
  writeFileSync(join(dir, 'role.md'), role);
  writeFileSync(join(dir, 'hooks.mjs'), hooks);
  writeFileSync(join(dir, 'config.json'), JSON.stringify({
    workspace: 'TEXAMPLE', app: 'AEXAMPLE', bot_user: 'UBOT', users: ['UREADER'], channels: [],
    context_path: join(dir, 'role.md'), context_sha256: createHash('sha256').update(role).digest('hex'),
    state_path: join(dir, `${mode}.db`),
    router: { base_url: `http://127.0.0.1:${port}/v1`, key_env: 'EXAMPLE_KEY', models: ['example-model'] },
    slack: { bot_token_env: 'EXAMPLE_BOT_TOKEN', app_token_env: 'EXAMPLE_APP_TOKEN' },
  }));
  const stryker = (globalThis as { __stryker__?: { activeMutant?: string } }).__stryker__;
  const child = spawn(process.execPath, ['--experimental-transform-types', '--no-warnings', '--import',
    join(dir, 'hooks.mjs'), 'src/cli.ts', 'serve', '--config', join(dir, 'config.json')], {
    env: { PATH: process.env.PATH, EXAMPLE_KEY: 'example-key', EXAMPLE_BOT_TOKEN: token,
      EXAMPLE_APP_TOKEN: appToken, EXAMPLE_SLACK_PORT: String(port),
      // Mutation testing reaches the child through the variable its instrumented code reads.
      ...(stryker?.activeMutant === undefined ? {} : { __STRYKER_ACTIVE_MUTANT__: stryker.activeMutant }) },
  });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });
  const code = await new Promise((resolve) => child.on('close', resolve));
  server.close();
  return { code, output };
}

it('slack failures at start or after connecting never log the token', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agens-slack-'));
  try {
    const start = await serve('start', dir);
    const drop = await serve('drop', dir);
    for (const { output } of [start, drop]) {
      expect(output).not.toContain(token);
      expect(output).not.toContain(appToken);
    }
    const lines = (output: string) => output.trim().split('\n').map((line) => JSON.parse(line) as unknown);
    expect(start.code).toBe(1);
    expect(lines(start.output)).toEqual([expect.objectContaining({ event: 'command_failed',
      error: 'slack_start_failed', code: 'slack_webapi_request_error', name: 'Error' })]);
    expect(drop.code).toBe(1);
    expect(lines(drop.output)).toEqual(expect.arrayContaining([
      expect.objectContaining({ event: 'socket_mode_started' }),
      expect.objectContaining({ event: 'unhandled_rejection', code: 'slack_webapi_platform_error' })]));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

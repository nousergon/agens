import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http, { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import { inspect } from 'node:util';
import { WebClient } from '@slack/web-api';
import { App, SocketModeReceiver } from '@slack/bolt';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '../src/config.js';
import { failure } from '../src/errors.js';
import type { Event } from '../src/events.js';
import { Health } from '../src/health.js';
import { check, fire, Fires } from '../src/lead.js';
import { Catalog } from '../src/catalog.js';
import { proposalDir } from '../src/proposal.js';
import { ACKNOWLEDGED, log, Runtime } from '../src/runtime.js';
import { keepNotices, slack, slackManifest, slackScopeCheck, threadHistory } from '../src/slack.js';
import type { RepliesClient } from '../src/slack.js';
import { State } from '../src/state.js';
import { cli } from './child.js';

const token = 'synthetic-bot-token-never-logged';
const appToken = 'synthetic-app-token-never-logged';
const routerKey = 'synthetic-router-key-never-logged';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

// 'reset' resets every connection. 'drop' connects Socket Mode, drops the connection, then refuses the token.
async function endpoint(mode: 'reset' | 'drop'): Promise<{ port: number; close: () => Promise<void> }> {
  let opened = false;
  let port = 0;
  const server: Server = createServer((request: IncomingMessage, response: ServerResponse) => {
    request.resume();
    const json = (body: object) => response.writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify(body));
    if (mode === 'reset') return request.socket.destroy();
    if (request.url === '/api/auth.test') {
      response.setHeader('x-oauth-scopes', 'app_mentions:read,im:history,im:read');
      return json({ ok: true, user_id: 'UBOT', bot_id: 'BBOT' });
    }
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
    router: { base_url: `http://127.0.0.1:${port}/v1`, key_env: 'EXAMPLE_KEY', model: 'example-model' },
    slack: { bot_token_env: 'EXAMPLE_BOT_TOKEN', app_token_env: 'EXAMPLE_APP_TOKEN' },
  } satisfies Config;
}

it('serve posts a decision once across restarts, skips a repeat, then posts again after success', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agens-notices-'));
  const track = { runner: 'routine' as const, repo: 'example/strategy', number: 7,
    fire_url: 'https://api.example/fire', token_file: join(dir, 'routine') };
  const leads = { tracks: [track], authors: ['lead-bot'] as [string], silent_minutes: 60, max_live: 1, max_runs_per_day: 40 };
  const settings = { ...config(dir, 0), leads, channels: ['CEXAMPLE'], state_path: join(dir, 'state.db') };
  const fires = new Fires(settings.state_path);
  const postMessage = vi.fn(async () => ({}));
  const pass = () => keepNotices(settings, { chat: { postMessage } })();
  const info = vi.spyOn(log, 'info').mockImplementation(() => {});
  const end = async (reason: string) => {
    const run = await fire(leads, fires, async () => ({ session_url: 'https://example.org' }), track, Date.now(), async () => {});
    await check(leads, fires, async () => [{ author: 'lead-bot', at: Date.now(),
      body: `stopped at · fire ${run.fire_id} · #3 · ${reason}` }], async () => 0);
  };
  try {
    await end('needs_decision');
    await pass();
    expect(postMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ channel: 'CEXAMPLE',
      text: 'The lead of example/strategy#7 has a question: https://github.com/example/strategy/issues/7'
        + ' It starts again with a new approval.' }));
    await end('needs_decision');
    await pass();
    await pass();
    expect(postMessage).toHaveBeenCalledTimes(1);
    await end('done');
    await end('needs_decision');
    await keepNotices({ ...settings, leads: { ...leads, notices: 'agent' } }, { chat: { postMessage } })();
    expect(postMessage).toHaveBeenCalledTimes(1);
    await end('done');
    await end('needs_decision');
    await pass();
    expect(postMessage).toHaveBeenCalledTimes(2);
    expect(info.mock.calls.map(([line]) => (line as { event: string }).event)
      .filter((event) => event.startsWith('lead_notice_')))
      .toEqual(['lead_notice_posted', 'lead_notice_skipped', 'lead_notice_posted']);
  } finally {
    fires.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

async function serve(mode: 'reset' | 'drop', dir: string) {
  const { port, close } = await endpoint(mode);
  writeFileSync(join(dir, 'config.json'), JSON.stringify(config(dir, port)));
  try {
    // A non-default rejection mode must not bypass the fatal handler.
    return await cli(dir, port, ['serve', '--config', join(dir, 'config.json')], {
      NODE_OPTIONS: '--unhandled-rejections=warn', EXAMPLE_KEY: routerKey, EXAMPLE_BOT_TOKEN: token,
      EXAMPLE_APP_TOKEN: appToken });
  } finally {
    await close();
  }
}

it('missing_right_leaves_silence', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agens-reactions-'));
  const settings = config(dir, 0);
  const state = new State(settings);
  vi.stubEnv('EXAMPLE_BOT_TOKEN', token);
  vi.stubEnv('EXAMPLE_APP_TOKEN', appToken);
  const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
  let refused = false;
  const call = vi.spyOn(WebClient.prototype, 'apiCall').mockImplementation(async (method) => {
    if (method === 'chat.postMessage') return { ok: true };
    const error = refused ? 'missing_scope' : method === 'reactions.add' ? 'already_reacted' : 'no_reaction';
    throw Object.assign(new Error(token), { data: { ok: false, error } });
  });
  try {
    const transport = slack(settings, state, new Catalog(async () => []));
    const runtime = new Runtime(settings, state, async () => ({ reply: 'Hello back.', served: 'example-model' }),
      transport.send, transport.history, undefined, true, transport.react);
    const ask = (event_id: string) => runtime.receive({ event_id, team_id: settings.workspace, api_app_id: settings.app,
      event: { type: 'message', channel: 'DREADER', channel_type: 'im', user: 'UREADER',
        ts: '2.000', thread_ts: '1.000', text: 'Hello' } }, new AbortController().signal);
    await ask('already');
    const reaction = { channel: 'DREADER', timestamp: '2.000', name: 'eyes' };
    expect(call.mock.calls).toEqual([['reactions.add', reaction], ['chat.postMessage', expect.objectContaining({
      thread_ts: '1.000', text: 'Hello back.' })], ['reactions.remove', reaction]]);
    expect(warn).not.toHaveBeenCalled();
    refused = true;
    call.mockClear();
    for (const id of ['first', 'second']) expect(await ask(id)).toMatchObject({ status: 'delivered' });
    expect(call.mock.calls.filter(([method]) => method === 'chat.postMessage').map(([, args]) => args?.text))
      .toEqual([ACKNOWLEDGED, 'Hello back.', ACKNOWLEDGED, 'Hello back.']);
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      event: 'slack_reaction_refused', platform: 'missing_scope' }));
    expect(JSON.stringify(warn.mock.calls)).not.toContain(token);

    // A lost response can leave eyes on the message even though add threw.
    refused = false;
    call.mockRejectedValueOnce(Object.assign(new Error(token), { code: 'ECONNRESET' }));
    expect(await ask('lost')).toMatchObject({ status: 'delivered' });
    expect(call).toHaveBeenLastCalledWith('reactions.remove', reaction);
    expect(warn).toHaveBeenCalledTimes(1);
  } finally {
    state.close();
    rmSync(dir, { recursive: true });
  }
});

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
      channel: 'DREADER', thread: '1.000', ts: '1.000', threaded: false }, 'Hello back.').catch((error: unknown) => error);
    const started: unknown = await transport.start(new Runtime(settings, state, vi.fn(), transport.send, transport.history))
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
    expect(lines(start.output)).toEqual([
      expect.objectContaining({ event: 'slack_scopes_unread', name: 'Error', code: 'slack_webapi_request_error' }),
      expect.objectContaining({ event: 'command_failed', error: 'slack_start_failed',
        name: 'Error', code: 'slack_webapi_request_error' }),
    ]);
    expect(drop.code).toBe(1);
    const [scopes, first, ...rest] = lines(drop.output);
    expect(scopes).toEqual(expect.objectContaining({ event: 'slack_scopes_missing', scopes: ['chat:write', 'reactions:write'] }));
    expect(first).toEqual(expect.objectContaining({ event: 'socket_mode_started' }));
    // The SDK's error line and the rejection are written in the same tick; either may come first.
    expect(rest).toHaveLength(2);
    expect(rest).toEqual(expect.arrayContaining([
      expect.objectContaining({ event: 'slack_sdk_error' }),
      expect.objectContaining({ event: 'uncaught_exception', origin: 'unhandledRejection', error: 'unexpected_error',
        name: 'Error', code: 'slack_webapi_platform_error', platform: 'invalid_auth' })]));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

it('serve retries a failed canvas write five minutes from startup even after a slow response', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agens-canvas-'));
  const items_path = join(dir, 'items.json');
  const settings: Config = { ...config(dir, 0), channels: ['CEXAMPLE'], todo: { canvas: 'FCANVAS', channel: 'CEXAMPLE', items_path, title: 'To-do list',
    tell: { users: ['UREADER'], timezone: 'UTC', from_hour: 8, to_hour: 18, every_minutes: 60 } } };
  const state = new State(settings);
  vi.stubEnv('EXAMPLE_BOT_TOKEN', token);
  vi.stubEnv('EXAMPLE_APP_TOKEN', appToken);
  vi.spyOn(SocketModeReceiver.prototype, 'start').mockResolvedValue({ ok: true });
  const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
  vi.spyOn(log, 'info').mockImplementation(() => {});
  let writes = 0;
  vi.spyOn(WebClient.prototype, 'apiCall').mockImplementation(async (method) => {
    if (method === 'auth.test') return { ok: true, user_id: settings.bot_user, bot_id: 'BBOT' };
    if (method !== 'canvases.edit') throw new Error('unexpected Slack method');
    if (++writes === 1) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      throw Object.assign(new Error('private'), { data: { error: 'canvas_not_found' } });
    }
    return { ok: true };
  });
  vi.useFakeTimers();
  try {
    writeFileSync(items_path, JSON.stringify({ generated_utc: new Date().toISOString(), rows: [] }));
    const transport = slack(settings, state, new Catalog(async () => []));
    await transport.start(new Runtime(settings, state, vi.fn(), transport.send, transport.history));
    await vi.advanceTimersByTimeAsync(299_999);
    expect(writes).toBe(1);
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ error: 'todo_pass_failed', platform: 'canvas_not_found' }));
    await vi.advanceTimersByTimeAsync(1);
    // The list and the title are one write each.
    expect(writes).toBe(3);
    expect(warn).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
    state.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it.each(['approvals', 'leads'])('Home publishes the model with %s only for a listed user in the configured workspace and app', async (feature) => {
  const dir = mkdtempSync(join(tmpdir(), 'agens-home-'));
  const settings: Config = config(dir, 0);
  if (feature === 'approvals') {
    settings.approvals = { approvers: ['UREADER'], repos: ['example/project'], outbox_path: dir, expire_minutes: 60,
      github_api_url: 'https://api.github.example' };
  } else {
    settings.leads = { tracks: [{ runner: 'api', repo: 'example/project', number: 7 }],
      authors: ['lead-bot'], silent_minutes: 60, max_live: 1, max_runs_per_day: 40,
      run: { brief_path: join(dir, 'brief.md'), brief_sha256: '0'.repeat(64), timeout_s: 600,
        out_path: join(dir, 'out'), workdir: join(dir, 'work'), max_steps: 50 } };
  }
  const state = new State(settings);
  vi.stubEnv('EXAMPLE_BOT_TOKEN', token);
  vi.stubEnv('EXAMPLE_APP_TOKEN', appToken);
  const init = vi.spyOn(SocketModeReceiver.prototype, 'init');
  vi.spyOn(SocketModeReceiver.prototype, 'start').mockResolvedValue({ ok: true });
  const call = vi.spyOn(WebClient.prototype, 'apiCall').mockImplementation(async (method) => {
    if (method === 'auth.test') return { ok: true, user_id: settings.bot_user, bot_id: 'BBOT' };
    if (method === 'views.publish') return { ok: true };
    throw new Error('unexpected Slack method');
  });
  try {
    const transport = slack(settings, state, new Catalog(async () => []));
    await transport.start(new Runtime(settings, state, vi.fn(), transport.send, transport.history));
    const [app] = init.mock.calls[0]!;
    const open = (team_id: string | undefined, api_app_id: string | undefined, user: string, tab = 'home') =>
      app.processEvent({ ack: vi.fn(), body: { type: 'event_callback', team_id, api_app_id, event_id: 'EvHome',
        event: { type: 'app_home_opened', user, tab } } });
    await open(settings.workspace, settings.app, 'UOTHER');
    await open('TOTHER', settings.app, 'UREADER');
    await open(settings.workspace, 'AOTHER', 'UREADER');
    await open(undefined, settings.app, 'UREADER');
    await open(settings.workspace, undefined, 'UREADER');
    await open(settings.workspace, settings.app, 'UREADER', 'messages');
    expect(call.mock.calls.filter(([method]) => method === 'views.publish')).toEqual([]);
    await open(settings.workspace, settings.app, 'UREADER');
    expect(call.mock.calls.filter(([method]) => method === 'views.publish')).toEqual([
      ['views.publish', expect.objectContaining({ user_id: 'UREADER', view: { type: 'home', blocks: [
        expect.objectContaining({ text: { type: 'mrkdwn', text: 'Agent model: example-model (settings)' } }),
        ...(feature === 'leads' ? [expect.objectContaining({
          text: { type: 'mrkdwn', text: 'example/project#7: example-model (agent, settings)' },
        })] : []),
      ] } })],
    ]);
  } finally {
    state.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('slack app manifest', () => {
  const base: Config = {
    workspace: 'TEXAMPLE', app: 'AEXAMPLE', bot_user: 'UBOT', users: ['UREADER'], channels: [],
    context_path: 'role.md', context_sha256: '0'.repeat(64), state_path: ':memory:',
    router: { base_url: 'https://router.example/v1', key_env: 'EXAMPLE_KEY', model: 'example-model' },
  };
  const scopes = (output: string) => output.split('\n')
    .filter((line) => line.startsWith('      - ') && line.includes(':'))
    .map((line) => line.slice('      - '.length));
  const events = (output: string) => output.split('\n')
    .filter((line) => line.startsWith('      - ') && !line.includes(':'))
    .map((line) => line.slice('      - '.length));

  it('the base manifest omits identifiers and enables Home for the picker or approvals', async () => {
    const output = slackManifest(base, 'Example Agent');
    expect(output).toContain('display_information:\n  name: Example Agent\n');
    expect(scopes(output)).toEqual(['app_mentions:read', 'chat:write', 'im:history', 'im:read', 'reactions:write']);
    expect(events(output)).toEqual(['app_mention', 'message.im']);
    expect(output).toContain('socket_mode_enabled: true');
    expect(output).not.toContain('app_home');
    expect(output).not.toContain('interactivity');
    expect(output).not.toContain('TEXAMPLE');
    expect(output).not.toContain('AEXAMPLE');
    expect(output).not.toContain('UBOT');

    for (const settings of [
      { ...base, health_path: '/tmp/health', model_picker: { choosers: ['UREADER'] } },
      { ...base, approvals: { approvers: ['UREADER'], repos: ['example/repo'],
        outbox_path: '/tmp/outbox', expire_minutes: 60, github_api_url: 'https://api.github.example' } },
    ] satisfies Config[]) {
      const home = slackManifest(settings, 'Example');
      expect(home).toContain('home_tab_enabled: true');
      expect(events(home)).toContain('app_home_opened');
      expect(home).toContain('interactivity:\n    is_enabled: true');
      expect(scopes(home)).toEqual(scopes(output));
    }

    const dir = mkdtempSync(join(tmpdir(), 'agens-manifest-'));
    try {
      const settings = { ...config(dir, 0), slack: { bot_token_env: 'EXAMPLE_BOT_TOKEN',
        app_token_env: 'EXAMPLE_APP_TOKEN' } };
      writeFileSync(join(dir, 'config.json'), JSON.stringify(settings));
      const run = await cli(dir, 0, ['slack', 'manifest', '--config', join(dir, 'config.json'),
        '--name', 'Example Agent'], { EXAMPLE_BOT_TOKEN: token, EXAMPLE_APP_TOKEN: appToken });
      expect(run).toMatchObject({ code: 0, stderr: '' });
      expect(run.stdout).toContain('name: Example Agent');
      expect(run.stdout).not.toContain('TEXAMPLE');
      expect(run.stdout).not.toContain('AEXAMPLE');
      expect(run.stdout).not.toContain('UBOT');
      expect(run.stdout).not.toContain(token);
      expect(run.stdout).not.toContain(appToken);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it('thread_history adds the history scopes once each and keeps them sorted', () => {
    const output = slackManifest({ ...base, thread_history: { max_messages: 20, max_chars: 4000 } }, 'Example');
    expect(events(output)).toEqual(['app_mention', 'message.im', 'message.channels', 'message.groups']);
    expect(scopes(output)).toEqual(['app_mentions:read', 'channels:history', 'chat:write',
      'groups:history', 'im:history', 'im:read', 'reactions:write']);
  });

  it('todo adds the same canvas grant to the manifest and the scope check', async () => {
    const settings: Config = { ...base, channels: ['CEXAMPLE'], todo: { canvas: 'FCANVAS', channel: 'CEXAMPLE', items_path: 'items.json', title: 'To-do list',
      tell: { users: ['UREADER'], timezone: 'UTC', from_hour: 8, to_hour: 18, every_minutes: 60 } } };
    const granted = scopes(slackManifest(base, 'Example'));
    const extra = ['canvases:read', 'canvases:write'];
    expect(scopes(slackManifest(settings, 'Example'))).toEqual([...granted, ...extra].sort());
    vi.spyOn(log, 'error').mockImplementation(() => {});
    const client = new WebClient(token);
    vi.spyOn(client.auth, 'test').mockResolvedValue({ ok: true, response_metadata: { scopes: granted } });
    expect(await slackScopeCheck(settings, client)()).toEqual(extra);
  });

  it('jobs add the channel read scopes', () => {
    const output = slackManifest({ ...base, channels: ['CEXAMPLE'], jobs: { daily: { channel: 'CEXAMPLE',
      prompt_path: 'prompt.md', prompt_sha256: '0'.repeat(64), timeout_s: 120 } } }, 'Example');
    expect(scopes(output)).toEqual(['app_mentions:read', 'channels:read', 'chat:write',
      'groups:read', 'im:history', 'im:read', 'reactions:write']);
  });
});

async function scopeHealth(run: (beat: () => Promise<unknown>, scopes: (header?: string) => void) => Promise<void>) {
  let header: string | undefined;
  // Fake HTTP, not auth.test: the SDK must turn the actual header into scope metadata.
  const client = new WebClient(token, { retryConfig: { retries: 0 }, adapter: async (request) => {
    expect(request.url).toBe('https://slack.com/api/auth.test');
    return { config: request, request: { path: '/api/auth.test' }, status: 200, statusText: 'OK',
      data: { ok: true, user_id: 'UBOT', bot_id: 'BBOT' },
      headers: header === undefined ? {} : { 'x-oauth-scopes': header } };
  } });
  const dir = mkdtempSync(join(tmpdir(), 'agens-scopes-'));
  const settings = { ...config(dir, 0), channels: ['CEXAMPLE'], jobs: { daily: { channel: 'CEXAMPLE',
    prompt_path: 'prompt.md', prompt_sha256: '0'.repeat(64), timeout_s: 120 } } };
  const state = new State(settings);
  const path = join(dir, 'health.json');
  const health = new Health(path, settings, state, new Catalog(async () => []), slackScopeCheck(settings, client));
  try {
    await run(async () => {
      await health.beat();
      return (JSON.parse(readFileSync(path, 'utf8')) as { slack_scopes_missing: unknown }).slack_scopes_missing;
    }, (scopes) => { header = scopes; });
  } finally {
    state.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

const jobsGrant = 'app_mentions:read, channels:read, chat:write, im:history, im:read, reactions:write';

it('slack_scope_missing_unseen_until_job', async () => {
  const error = vi.spyOn(log, 'error').mockImplementation(() => log);
  await scopeHealth(async (beat, scopes) => {
    scopes(jobsGrant);
    expect(await beat()).toEqual(['groups:read']);
    expect(await beat()).toEqual(['groups:read']);
    expect(error).toHaveBeenCalledExactlyOnceWith({ event: 'slack_scopes_missing', scopes: ['groups:read'] });

    scopes('im:history,chat:write,im:read,app_mentions:read');
    expect(await beat()).toEqual(['channels:read', 'groups:read', 'reactions:write']);
    expect(error).toHaveBeenCalledTimes(2);
    expect(error).toHaveBeenLastCalledWith({ event: 'slack_scopes_missing', scopes: ['channels:read', 'groups:read', 'reactions:write'] });

    scopes(`${jobsGrant}, groups:read`);
    expect(await beat()).toEqual([]);
    expect(error).toHaveBeenCalledTimes(2);

    scopes(jobsGrant);
    expect(await beat()).toEqual(['groups:read']);
    expect(error).toHaveBeenCalledTimes(3);
  });
});

it('a missing or malformed OAuth scope header never leaves an old healthy scope report', async () => {
  const error = vi.spyOn(log, 'error').mockImplementation(() => log);
  await scopeHealth(async (beat, scopes) => {
    scopes(`${jobsGrant}, groups:read`);
    expect(await beat()).toEqual([]);
    scopes();
    expect(await beat()).toBeNull();
    scopes(`${jobsGrant}, groups:read,,${token}`);
    expect(await beat()).toBeNull();
    expect(error).toHaveBeenCalledExactlyOnceWith({ event: 'slack_scopes_unread', error: 'unexpected_error', name: 'TypeError' });

    scopes(jobsGrant);
    expect(await beat()).toEqual(['groups:read']);
    expect(error).toHaveBeenLastCalledWith({ event: 'slack_scopes_missing', scopes: ['groups:read'] });
  });
});

describe('thread history reader', () => {
  const event: Event = { event_id: 'example-event', kind: 'mention', text: 'Current question', channel: 'CEXAMPLE',
    thread: '100.000001', ts: '100.000050', threaded: true };
  const settings = (caps = { max_messages: 200, max_chars: 200_000 }): Config => ({
    ...config(tmpdir(), 1), state_path: ':memory:', users: ['UREADER', 'UOTHERREADER'], thread_history: caps });
  type Message = { ts: string; user?: string; text?: string; subtype?: string };
  const message = (n: number, user: string, text: string, extra: object = {}): Message =>
    ({ ts: `100.${String(n).padStart(6, '0')}`, user, text, ...extra });
  const client = (pages: Message[][]) => {
    const replies = vi.fn(async ({ cursor }: { cursor?: string }) => {
      const index = cursor ? Number(cursor) : 0;
      return { messages: pages[index] ?? [], response_metadata: { next_cursor: index + 1 < pages.length ? String(index + 1) : '' } };
    });
    return { replies, client: { conversations: { replies } } satisfies RepliesClient };
  };
  const signal = new AbortController().signal;

  it('only this bot and allowed users reach the model, as earlier turns in thread order', async () => {
    const info = vi.spyOn(log, 'info').mockImplementation(() => log);
    const { client: fake, replies } = client([[
      message(1, 'UBOT', 'Leading bot text'),
      message(2, 'UREADER', '<@UBOT>  First &lt;b&gt; &amp;lt; question '),
      message(3, 'USTRANGER', 'Stranger text'),
      message(4, 'UOTHERBOT', 'Other bot text', { bot_id: 'BOTHER', subtype: 'bot_message' }),
      message(5, 'UREADER', 'Joined text', { subtype: 'channel_join' }),
      message(6, 'UBOT', 'Bot answer'),
      message(7, 'UOTHERREADER', '<@UBOT>'),
      message(8, 'UOTHERREADER', 'Second question'),
      message(50, 'UREADER', 'Current question'),
      message(60, 'UREADER', 'Later text'),
    ]]);
    const turns = await threadHistory(settings(), fake)(event, signal);
    expect(turns).toEqual([
      { role: 'user', content: 'First <b> &lt; question' },
      { role: 'assistant', content: 'Bot answer' },
      { role: 'user', content: 'Second question' },
    ]);
    expect(replies).toHaveBeenCalledExactlyOnceWith({ channel: 'CEXAMPLE', ts: '100.000001', limit: 200 });
    expect(info).toHaveBeenCalledExactlyOnceWith({ event: 'thread_history_read', event_id: 'example-event',
      turns: 3, dropped: 0 });
  });

  it('a mention of a person does not take the thread from a bot outside the context limit', async () => {
    const { client: fake } = client([[message(1, 'UBOT', 'Answer'), message(2, 'UREADER', 'Ask <@UVISITOR>')],
      [message(3, 'UVISITOR', 'Here'), message(4, 'UREADER', 'More')]]);
    const history = threadHistory(settings({ max_messages: 1, max_chars: 1000 }), fake);
    expect(await history({ ...event, implicit: true }, signal)).toEqual([{ role: 'user', content: 'More' }]);
  });

  it('a broadcast or file share can redirect a thread without entering model history', async () => {
    const messages = [message(1, 'UBOT', 'Answer'),
      message(2, 'UREADER', 'Ask <@UOTHER>', { subtype: 'thread_broadcast' })];
    const read = () => threadHistory(settings(), client([messages]).client)({ ...event, implicit: true }, signal);
    expect(await read()).toBeNull();
    messages.push(message(3, 'UREADER', 'Ask <@UBOT>', { subtype: 'file_share' }));
    expect(await read()).toEqual([]);
  });

  it.each([{}, { subtype: 'file_share' }])('a missing author cannot leave the previous agent in charge (%j)', async (extra) => {
    const { client: fake } = client([[message(1, 'UBOT', 'Answer'), { ts: '100.000002', text: '<@UOTHER>', ...extra }]]);
    await expect(threadHistory(settings(), fake)({ ...event, implicit: true }, signal)).rejects.toThrow('slack_history_failed');
  });

  it('an older page cannot give the thread back to a previous bot', async () => {
    const { client: fake } = client([[message(1, 'UREADER', 'Question'),
      message(3, 'UOTHER', 'Latest', { bot_id: 'BOTHER' })], [message(2, 'UBOT', 'Earlier')]]);
    await expect(threadHistory(settings(), fake)({ ...event, implicit: true }, signal)).rejects.toThrow('slack_history_failed');
  });

  it('a missing cursor cannot route a reply from a partial thread', async () => {
    const replies = async () => ({ messages: [message(1, 'UBOT', 'Answer')], has_more: true });
    const history = threadHistory(settings(), { conversations: { replies } });
    await expect(history({ ...event, implicit: true }, signal)).rejects.toThrow('slack_history_failed');
  });

  it('a long thread keeps its newest turns within both caps, which count only earlier messages', async () => {
    vi.spyOn(log, 'info').mockImplementation(() => log);
    const history = [1, 2, 3, 4, 5, 6].map((n) =>
      message(n, n % 2 ? 'UREADER' : 'UBOT', String(n).repeat(300)));
    const read = (caps: { max_messages: number; max_chars: number }) =>
      threadHistory(settings(caps), client([history]).client)(event, signal);
    // Count cap: the newest three are 4 (bot), 5 and 6; the leading bot turn is dropped.
    expect((await read({ max_messages: 3, max_chars: 200_000 }))!.map((turn) => turn.content[0]))
      .toEqual(['5', '6']);
    // Character cap: 3 x 300 fits in 1000; a fourth turn would pass it.
    expect((await read({ max_messages: 200, max_chars: 1000 }))!.map((turn) => turn.content[0]))
      .toEqual(['5', '6']);
    // 4 x 300 = 1200: the cap counts earlier turns only, never the current message.
    expect(await read({ max_messages: 200, max_chars: 1200 })).toHaveLength(4);
    expect(await read({ max_messages: 200, max_chars: 1199 })).toHaveLength(2);
  });

  it('a thread longer than the page limit fails closed rather than losing its newest turns', async () => {
    const pages = Array.from({ length: 7 }, (_, n) => [message(n + 1, 'UREADER', `Page ${n}`)]);
    const { client: fake, replies } = client(pages);
    await expect(threadHistory(settings(), fake)(event, signal)).rejects.toThrow('slack_history_failed');
    expect(replies).toHaveBeenCalledTimes(5);
    // Reading stops at the page that reaches the current message.
    const reaching = client([[message(1, 'UREADER', 'One')], [message(50, 'UREADER', 'Current')], [message(60, 'UREADER', 'Later')]]);
    vi.spyOn(log, 'info').mockImplementation(() => log);
    expect(await threadHistory(settings(), reaching.client)(event, signal)).toEqual([{ role: 'user', content: 'One' }]);
    expect(reaching.replies).toHaveBeenCalledTimes(2);
  });

  it('a failed history read surfaces only a fixed code and its diagnosis', async () => {
    const cause = Object.assign(new Error('Stranger text'), { data: { error: 'missing_scope' } });
    const fake = { conversations: { replies: vi.fn(async () => { throw cause; }) } } satisfies RepliesClient;
    const error: unknown = await threadHistory(settings(), fake)(event, signal).catch((thrown: unknown) => thrown);
    expect(failure(error)).toStrictEqual({ error: 'slack_history_failed', name: 'Error', platform: 'missing_scope' });
    expect(inspect(error, { depth: Infinity, showHidden: true })).not.toMatch(/Stranger/);
  });
});

it('a tap redraws every start on the card, not only the one its button names', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agens-starts-'));
  const settings: Config = { ...config(dir, 0), state_path: join(dir, 'state.db'),
    approvals: { approvers: ['UREADER'], repos: ['example/queue'], outbox_path: dir, expire_minutes: 60, github_api_url: 'https://api.github.example' },
    leads: { tracks: [1, 2].map((number) => ({ runner: 'api' as const, repo: 'example/queue', number })), authors: ['lead-bot'],
      silent_minutes: 60, max_live: 2, max_runs_per_day: 40 } };
  const state = new State(settings);
  vi.stubEnv('EXAMPLE_BOT_TOKEN', token);
  vi.stubEnv('EXAMPLE_APP_TOKEN', appToken);
  vi.spyOn(log, 'info').mockImplementation(() => {});
  vi.spyOn(App.prototype, 'init').mockResolvedValue();
  vi.spyOn(App.prototype, 'start').mockResolvedValue(undefined as never);
  const action = vi.spyOn(App.prototype, 'action');
  const call = vi.spyOn(WebClient.prototype, 'apiCall').mockResolvedValue({ ok: true, ts: '2.000' } as never);
  try {
    const transport = slack(settings, state, new Catalog(async () => []));
    await transport.start({} as Runtime);
    const outbox = proposalDir(settings, 'Ev-1');
    mkdirSync(outbox);
    const until = new Date().toISOString().slice(0, 10);
    for (const number of [1, 2]) {
      writeFileSync(join(outbox, `${number}.json`), JSON.stringify({ kind: 'lead_start', repo: 'example/queue', number, until }));
    }
    await transport.offer!({ event_id: 'Ev-1', channel: 'DREADER', thread: '1.000' } as Event);
    const { blocks } = call.mock.calls[0]![1] as { blocks: { elements?: { value?: string }[] }[] };
    const update = vi.fn();
    const approve = (action.mock.calls as unknown[][]).find(([id]) => id === 'proposal_approve')![1] as (args: object) => Promise<void>;
    await approve({ ack: async () => {}, client: { chat: { update } }, body: { team: { id: settings.workspace },
      api_app_id: settings.app, user: { id: 'UREADER' }, channel: { id: 'DREADER' }, message: { ts: '2.000' },
      actions: [{ type: 'button', action_id: 'proposal_approve', value: blocks.at(-1)!.elements![0]!.value }] } });
    expect(JSON.stringify(update.mock.calls).match(/Approved by <@UREADER>/g)).toHaveLength(2);
  } finally {
    state.close();
    rmSync(dir, { recursive: true });
  }
});

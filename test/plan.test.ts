import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { tool } from 'ai';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import type { Config } from '../src/config.js';
import { codexFolder } from '../src/config.js';
import { catalog } from '../src/catalog.js';
import { start } from '../src/trace.js';
import { router } from '../src/router.js';
import { planReply, serveTools } from '../src/plan.js';

// Every test spawns for real unless one sets `spawned` to return its own child.
const spawned = vi.hoisted(() => ({ child: undefined as (() => unknown) | undefined }));
vi.mock('node:child_process', async (actual) => {
  const real = await actual<typeof import('node:child_process')>();
  return { ...real, spawn: (...args: Parameters<typeof real.spawn>) => spawned.child?.() ?? real.spawn(...args) };
});

const traceId = '0123456789abcdef'.repeat(2);
let folder: string;
const base = { callSite: 'reply 1.000', model: 'sample', baseUrl: 'http://127.0.0.1:7123/v1', key: 'invented', system: 'Answer plainly.',
  turns: [{ role: 'user', content: 'Hi' }] as const };

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'agens-acp-'));
  vi.stubEnv('PATH', folder + delimiter + process.env.PATH);
  vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', 'invented-signin');
});

afterEach(() => {
  spawned.child = undefined;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  rmSync(folder, { recursive: true, force: true });
});

function agent(scenario: 'reply' | 'tools' | 'limit' | 'cancel' | 'wrong-model' | 'late-update' | 'draft' | 'no-ids') {
  const path = join(folder, 'krepis-agent');
  const evidence = join(folder, 'record.json');
  writeFileSync(path, `#!${process.execPath}
const { createInterface } = require('node:readline');
const { writeFileSync } = require('node:fs');
const record = ${JSON.stringify(evidence)};
const scenario = ${JSON.stringify(scenario)};
const send = (body) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...body }) + '\\n');
const methods = [];
let session;
createInterface({ input: process.stdin }).on('close', () => writeFileSync(record, JSON.stringify(methods)))
  .on('line', async (line) => {
    const { method, params, id } = JSON.parse(line);
    methods.push(method);
    if (method === 'initialize') {
      if (process.argv[2] !== 'sample' || process.env.KREPIS_ROUTER_URL !== 'http://127.0.0.1:7123'
          || process.env.KREPIS_ROUTER_KEY !== 'invented') process.exit(2);
      writeFileSync(record + '.env', JSON.stringify(process.env));
      writeFileSync(record + '.args', JSON.stringify(process.argv));
      send({ id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true } } } });
    }
    if (method === 'session/new') {
      session = params;
      if (!session._meta.krepis.externalTools || session._meta.krepis.systemPrompt !== 'Answer plainly.') process.exit(3);
      send({ id, result: { sessionId: 'session' } });
    }
    if (method !== 'session/prompt') return;
    if (scenario === 'cancel') {
      writeFileSync(record, JSON.stringify(methods));
      return;
    }
    if (scenario === 'limit') {
      send({ id, error: { code: -32003, message: 'Limit reached', data: { resetsAt: '2027-01-04T00:00:00Z' } } });
      return;
    }
    let text = 'Hi back';
    const update = (body) => send({ method: 'session/update', params: { sessionId: 'session', update: body } });
    if (scenario === 'late-update') {
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Checking. ' } });
      update({ sessionUpdate: 'tool_call', toolCallId: 'call-1', title: 'bash' });
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hi back' } });
      // Late news about the call already made, and the same call announced again: neither is a new step.
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'call-1', status: 'completed' });
      update({ sessionUpdate: 'tool_call', toolCallId: 'call-1', title: 'bash' });
      send({ id, result: { stopReason: 'end_turn', _meta: { workedBy: [{ model: 'sample', family: 'example' }] } } });
      return;
    }
    if (scenario === 'tools') {
      const server = session.mcpServers[0];
      const unauthenticated = await fetch(server.url);
      if (unauthenticated.status !== 401 || new URL(server.url).hostname !== '127.0.0.1') process.exit(4);
      // Progress text before each tool call, which is not part of the reply.
      send({ method: 'session/update', params: { sessionId: 'session',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Let me check. ' } } } });
      send({ method: 'session/update', params: { sessionId: 'session',
        update: { sessionUpdate: 'tool_call', toolCallId: 'call-1', title: 'bash' } } });
      for (const name of ['bash', 'report']) {
        if (name === 'report') {
          send({ method: 'session/update', params: { sessionId: 'session',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Now the report. ' } } } });
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        const response = await fetch(server.url, { method: 'POST',
          headers: { [server.headers[0].name]: server.headers[0].value, 'content-type': 'application/json',
            accept: 'application/json, text/event-stream' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name, arguments: { value: name } } }),
        });
        const payload = await response.json();
        text += ' ' + payload.result.content[0].text;
      }
    }
    if (scenario === 'draft' || scenario === 'no-ids') {
      for (const [messageId, text] of [['a', 'Dra'], ['a', 'ft'], ['b', 'Ans'], ['b', 'wer']]) {
        update({ sessionUpdate: 'agent_message_chunk', messageId: scenario === 'draft' ? messageId : undefined,
          content: { type: 'text', text } });
      }
    } else {
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
    }
    send({ id, result: { stopReason: 'end_turn',
      _meta: { workedBy: [{ model: scenario === 'wrong-model' ? 'different' : 'sample', family: 'example' }] } } });
  });
`);
  chmodSync(path, 0o755);
  return () => JSON.parse(readFileSync(evidence, 'utf8')) as string[];
}

it('plan_signin_from_file: the sign-in comes from the mounted file, in the environment and not the arguments', async () => {
  agent('reply');
  const file = join(folder, 'signin');
  writeFileSync(file, 'file-signin\n');
  vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN_FILE', file);
  const trace = start(traceId, 'trace-signin.jsonl.gz', {});
  await expect(planReply({ ...base, key: 'sk-' + base.key, trace, signal: AbortSignal.timeout(5000),
    turns: [{ role: 'user', content: 'Echo invented and file-signin' }] }))
    .resolves.toEqual({ reply: 'Hi back', served: 'sample', steps: 1 });
  trace.write(folder, 'ended');
  const text = gunzipSync(readFileSync(join(folder, 'trace-signin.jsonl.gz'))).toString();
  expect(text).toContain('Echo *** and ***');
  expect(text).not.toMatch(/invented|file-signin/);
  const env = JSON.parse(readFileSync(join(folder, 'record.json.env'), 'utf8')) as Record<string, string>;
  const args = JSON.parse(readFileSync(join(folder, 'record.json.args'), 'utf8')) as string[];
  expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe('file-signin');
  expect(args).not.toContain('file-signin');
});

it('a plan without a recorder never inherits the parent process trace', async () => {
  agent('reply');
  vi.stubEnv('TRACEPARENT', 'inherited');
  await planReply({ ...base, signal: AbortSignal.timeout(5000) });
  const env = JSON.parse(readFileSync(join(folder, 'record.json.env'), 'utf8')) as Record<string, string>;
  expect(env.TRACEPARENT).toBeUndefined();
});

it('codex_without_a_claude_signin: a model starts when the deployment has no Claude sign-in; the connector judges it', async () => {
  agent('reply');
  vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', '');
  await expect(planReply({ ...base, signal: AbortSignal.timeout(5000) }))
    .resolves.toEqual({ reply: 'Hi back', served: 'sample', steps: 1 });
});

it('codex_folder_without_a_database: the connector uses the one folder that the bash sandbox hides', async () => {
  agent('reply');
  vi.stubEnv('CODEX_HOME', join(folder, 'own'));
  await planReply({ ...base, statePath: ':memory:', signal: AbortSignal.timeout(5000) });
  const env = JSON.parse(readFileSync(join(folder, 'record.json.env'), 'utf8')) as Record<string, string>;
  expect(env.CODEX_HOME).toBe(join(folder, 'own'));
  expect(codexFolder(':memory:')).toBe(env.CODEX_HOME);
});

it('codex_home_missing: the connector gets a kept codex folder beside state_path with mode 0700', async () => {
  agent('reply');
  const statePath = join(folder, 'state.db');
  await expect(planReply({ ...base, statePath, signal: AbortSignal.timeout(5000) }))
    .resolves.toEqual({ reply: 'Hi back', served: 'sample', steps: 1 });
  const env = JSON.parse(readFileSync(join(folder, 'record.json.env'), 'utf8')) as Record<string, string>;
  expect(env.CODEX_HOME).toBe(join(folder, 'codex'));
  expect(statSync(join(folder, 'codex')).mode & 0o777).toBe(0o700);

  const blocker = join(folder, 'blocker');
  writeFileSync(blocker, 'not a folder');
  await expect(planReply({ ...base, statePath: join(blocker, 'state.db'), signal: AbortSignal.timeout(5000) }))
    .rejects.toThrow('model_setup');
});

it('a missing connector, failed tool server or invalid key is a setup failure', async () => {
  // No krepis-agent in the test folder: the shell exits 127 and the transport closes.
  await expect(planReply({ ...base, signal: AbortSignal.timeout(5000) })).rejects.toThrow('model_setup');

  const { Server } = await import('node:http');
  vi.spyOn(Server.prototype, 'listen').mockImplementationOnce(function (this: InstanceType<typeof Server>) {
    process.nextTick(() => this.emit('error', Object.assign(new Error('listen EMFILE'), { code: 'EMFILE' })));
    return this;
  });
  const make = tool({ inputSchema: z.object({ value: z.string() }), execute: async () => 'ran' });
  await expect(planReply({ ...base, signal: AbortSignal.timeout(5000), tools: { bash: make } })).rejects.toThrow('model_setup');
  await expect(planReply({ ...base, key: 'bad\nkey', signal: AbortSignal.timeout(5000) })).rejects.toThrow('model_setup');
});

// Out of file descriptors, Node returns a child with no pipes and emits 'error' a tick later: reading its pipes crashed
// the turn and left the tool server listening.
it('spawn_without_pipes_crashed: a start with no file descriptors is a setup failure and closes the tool server', async () => {
  const { ChildProcess } = await import('node:child_process');
  spawned.child = () => {
    const child = new ChildProcess();
    process.nextTick(() => child.emit('error', Object.assign(new Error('spawn EMFILE'), { code: 'EMFILE' })));
    return child;
  };
  const servers = () => process.getActiveResourcesInfo().filter((name) => name === 'TCPServerWrap').length;
  const before = servers();
  const make = tool({ inputSchema: z.object({ value: z.string() }), execute: async () => 'ran' });
  await expect(planReply({ ...base, signal: AbortSignal.timeout(5000), tools: { bash: make } })).rejects.toThrow('model_setup');
  await expect.poll(servers).toBe(before);
});

it('draft_joined_to_the_answer: only the last message is the reply', async () => {
  agent('draft');
  await expect(planReply({ ...base, signal: AbortSignal.timeout(5000) }))
    .resolves.toEqual({ reply: 'Answer', served: 'sample', steps: 1 });
});

it('connector_without_message_ids: all chunks belong to one message', async () => {
  agent('no-ids');
  await expect(planReply({ ...base, signal: AbortSignal.timeout(5000) }))
    .resolves.toEqual({ reply: 'DraftAnswer', served: 'sample', steps: 1 });
});

// Every tool_call_update cleared the reply, so a late update to a finished call dropped the answer.
it('late_tool_update_dropped_reply: only a new tool call clears the text and counts a step', async () => {
  agent('late-update');
  await expect(planReply({ ...base, signal: AbortSignal.timeout(5000) }))
    .resolves.toEqual({ reply: 'Hi back', served: 'sample', steps: 2 });
});

// A tool call that reached the loopback server after the session's deadline still ran.
it('tool_ran_after_abort: once the session aborts, the tool server takes no call and runs nothing', async () => {
  const execute = vi.fn(async () => 'ran');
  const abort = new AbortController();
  const server = await serveTools({ bash: tool({ inputSchema: z.object({ value: z.string() }), execute }) }, abort.signal, () => {});
  abort.abort(new Error('test deadline'));
  const call = await fetch(server.descriptor.url, { method: 'POST',
    headers: { Authorization: server.descriptor.headers[0]!.value, 'content-type': 'application/json',
      accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'bash', arguments: { value: 'late' } } }),
  }).then(async (response) => response.text(), () => 'refused');
  expect(call).toBe('refused');
  expect(execute).not.toHaveBeenCalled();
  server.close();
});

// A base URL ending in a slash once made router paths with a doubled slash.
it('trailing_slash_doubled_path: every router URL has one slash before its path', async () => {
  agent('reply');
  await expect(planReply({ ...base, baseUrl: base.baseUrl + '//', signal: AbortSignal.timeout(5000) }))
    .resolves.toMatchObject({ reply: 'Hi back' });
  vi.stubEnv('EXAMPLE_KEY', 'invented');
  const config: Config = {
    workspace: 'TEXAMPLE', app: 'AEXAMPLE', bot_user: 'UBOT', users: ['UREADER'], channels: [],
    state_path: ':memory:', context_path: 'role.md', context_sha256: '0'.repeat(64),
    router: { base_url: 'https://router.example/v1//', key_env: 'EXAMPLE_KEY', model: 'example-api' },
  };
  const urls: string[] = [];
  vi.stubGlobal('fetch', async (url: string) => {
    urls.push(String(url));
    return String(url).endsWith('/models') ? Response.json({ data: [] })
      : Response.json({ model: 'example-api', choices: [{ message: { content: 'Hi' } }] });
  });
  await router(config, 'Role')(base.turns, AbortSignal.timeout(5000), ['reply', '1.000']);
  expect(urls).toEqual(['https://router.example/v1/models', 'https://router.example/v1/chat/completions']);
});

it.each(['reply', 'wrong-model'] as const)('a plan keeps tool texts only after a validated reply (%s)', async (scenario) => {
  agent(scenario);
  const trace = start(traceId, 'trace-example.jsonl.gz', {});
  const tools = trace.tools({ read: tool({ inputSchema: z.object({ value: z.string() }),
    execute: async ({ value }) => 'result-' + value }) });
  // The connector can reuse an MCP request id. The plan outcome applies to both calls.
  for (const value of ['first', 'second']) {
    await tools.read!.execute!({ value }, { toolCallId: '7', messages: [], context: undefined });
  }
  const pending = planReply({ ...base, trace, signal: AbortSignal.timeout(5000) });
  if (scenario === 'wrong-model') await expect(pending).rejects.toThrow('model_setup');
  else await expect(pending).resolves.toMatchObject({ reply: 'Hi back' });
  trace.write(folder, scenario === 'reply' ? 'ended' : 'failed');
  const text = gunzipSync(readFileSync(join(folder, 'trace-example.jsonl.gz'))).toString();
  if (scenario === 'wrong-model') {
    expect(text).not.toMatch(/gen_ai.tool.call.(arguments|result)|first|second/);
    expect(text.match(/agens.unsent/g)).toHaveLength(2);
  } else {
    expect(text).toContain('result-first');
    expect(text).toContain('result-second');
    expect(text.match(/gen_ai.tool.call.arguments/g)).toHaveLength(2);
    expect(text).not.toContain('agens.unsent');
  }
});

// Progress text before a tool call was prepended to the reply (a lead's JSON then failed), and the step count was the
// tool calls plus one. The reply is the text after the last tool call; each run of tool calls is one model step.
it('tool_progress_reached_reply: offers only its own tools through the bearer-authenticated MCP server', async () => {
  agent('tools');
  const make = (result: string) => tool({ inputSchema: z.object({ value: z.string() }),
    execute: async ({ value }) => result + ' ' + value });
  const trace = start(traceId, 'trace-example.jsonl.gz', {});
  const tools = trace.tools({ bash: make('ran'), report: make('saved') });
  await expect(planReply({ ...base, signal: AbortSignal.timeout(5000), tools, trace }))
    .resolves.toEqual({ reply: 'Hi back ran bash saved report', served: 'sample', steps: 3 });
  trace.write(folder, 'ended');
  const lines = gunzipSync(readFileSync(join(folder, 'trace-example.jsonl.gz'))).toString().trim().split('\n');
  const spans = lines.map((line) => JSON.parse(line).scopeSpans[0].spans[0]);
  expect(spans.map((span) => span.name)).toEqual(['invoke_agent', 'execute_tool', 'execute_tool', 'chat']);
  expect(spans[0].attributes).toContainEqual({ key: 'agens.router_trace', value: { boolValue: true } });
  expect(lines[3]).toContain(base.system);
  expect(lines[3]).toContain('Hi back ran bash saved report');
  expect(lines[3]).not.toMatch(/gen_ai.usage|Let me check/);
});

it('sends session/cancel before the child sees EOF', async () => {
  const calls = agent('cancel');
  const abort = new AbortController();
  const trace = start(traceId, 'trace-cancel.jsonl.gz', {});
  const pending = planReply({ ...base, trace, signal: AbortSignal.any([abort.signal, AbortSignal.timeout(5000)]) });
  const failed = expect(pending).rejects.toThrow('test deadline');
  await expect.poll(calls).toContain('session/prompt');
  abort.abort(new Error('test deadline'));
  await failed;
  expect(trace.routerTrace).toBe(true);
  expect(calls()).toEqual(['initialize', 'session/new', 'session/prompt', 'session/cancel']);
});

it('an ACP limit keeps the reset time and never calls a second model', async () => {
  agent('limit');
  await expect(planReply({ ...base, signal: AbortSignal.timeout(5000) })).rejects.toThrow('model_limit');
  vi.stubEnv('EXAMPLE_KEY', 'invented');
  const config: Config = {
    workspace: 'TEXAMPLE', app: 'AEXAMPLE', bot_user: 'UBOT', users: ['UREADER'], channels: [],
    state_path: ':memory:', context_path: 'role.md', context_sha256: '0'.repeat(64),
    router: { base_url: base.baseUrl, key_env: 'EXAMPLE_KEY', model: base.model },
  };
  const attempts: Array<Record<string, unknown>> = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/models')) return Response.json({ data: [{ id: base.model, mode: 'claude-plan' }] });
    attempts.push(JSON.parse(String(init.body)));
    return Response.json({ model: 'example-api', choices: [{ message: { content: 'API answered.' } }] });
  });
  await expect(router(config, base.system)(base.turns, AbortSignal.timeout(5000), ['reply', '1.000'], 'event', 'UREADER'))
    .rejects.toMatchObject({ attempt: { model: base.model, error: 'model_limit', resetsAt: Date.parse('2027-01-04T00:00:00Z') } });
  expect(attempts).toEqual([]);
}, 10_000);

// Modes were taken from the named list when every row there had one, so a plan model it left out went to the API.
it('plan_mode_only_from_headerless: a plan model the named list omits still goes to ACP', async () => {
  agent('reply');
  vi.stubEnv('EXAMPLE_KEY', 'invented');
  const config: Config = {
    workspace: 'TEXAMPLE', app: 'AEXAMPLE', bot_user: 'UBOT', users: ['UREADER'], channels: [],
    state_path: ':memory:', context_path: 'role.md', context_sha256: '0'.repeat(64),
    router: { base_url: base.baseUrl, key_env: 'EXAMPLE_KEY', model: base.model },
    model_picker: { choosers: ['UREADER'] },
  };
  const attempts: unknown[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (!url.endsWith('/models')) {
      attempts.push(init.body);
      return Response.json({ model: 'example-api', choices: [{ message: { content: 'API answered.' } }] });
    }
    return Response.json({ data: new Headers(init.headers).has('anthropic-version')
      ? [{ id: 'example-api', mode: 'chat', display_name: 'Example (API)', description: 'v1' }]
      : [{ id: base.model, mode: 'claude-plan' }, { id: 'example-api', mode: 'chat' }] });
  });
  const inventory = catalog(config, true);
  const trace = start(traceId, 'trace-plan.jsonl.gz', {}, config);
  await expect(router(config, base.system, undefined, undefined, undefined, undefined, inventory)(
    base.turns, AbortSignal.timeout(5000), ['reply', 'a\n☃' + 'x'.repeat(90)], 'event', 'UREADER', undefined, trace))
    .resolves.toMatchObject({ reply: 'Hi back', served: base.model });
  trace.write(folder, 'ended');
  const text = gunzipSync(readFileSync(join(folder, 'trace-plan.jsonl.gz'))).toString();
  expect(text).toContain('Hi back');
  expect(text).toContain(base.system);
  expect(text).not.toContain('gen_ai.usage');
  expect(attempts).toEqual([]);
  const env = JSON.parse(readFileSync(join(folder, 'record.json.env'), 'utf8')) as Record<string, string>;
  expect(env.KREPIS_CALL_SITE).toBe('reply a__' + 'x'.repeat(71));
  expect(env.TRACEPARENT).toBe(trace.traceparent);
  expect(inventory.kind(base.model)).toBe('plan');
});

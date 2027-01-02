import type { PromptResponse } from '@agentclientprotocol/sdk';
import { ClientApp, ndJsonStream, RequestError } from '@agentclientprotocol/sdk';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Tool, ToolSet } from 'ai';
import type { ChildProcess } from 'node:child_process';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable, Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { codexFolder, kept, routerBase, secret } from './config.js';
import { classify, FixedError, ModelError } from './errors.js';
import type { Turn } from './router.js';
import { hide, type Trace } from './trace.js';

// Exported for its test only.
export async function serveTools(tools: ToolSet, signal: AbortSignal, called: () => void) {
  const token = randomBytes(32).toString('hex');
  const server = createServer(async (request, response) => {
    if (request.url !== '/mcp' || request.headers.authorization !== `Bearer ${token}`) {
      response.writeHead(401).end();
      return;
    }
    // A stateless Streamable HTTP transport belongs to one request.
    const mcp = new McpServer({ name: 'agens', version: '1' });
    const transport = new StreamableHTTPServerTransport({ enableJsonResponse: true });
    response.once('close', () => { void mcp.close(); });
    try {
      for (const [name, definition] of Object.entries(tools)) {
        const local = definition as Tool<Record<string, unknown>, unknown>;
        const execute = local.execute;
        if (!execute) continue;
        mcp.registerTool(name, { inputSchema: local.inputSchema as unknown as z.ZodObject,
          ...(typeof local.description === 'string' ? { description: local.description } : {}) }, async (args, request) => {
          // A call that arrives after the session ended runs nothing.
          if (signal.aborted) return { isError: true, content: [{ type: 'text', text: 'tool_refused' }] };
          called();
          try {
            const result = await execute(args, {
              toolCallId: String(request.requestId), messages: [], context: undefined, abortSignal: AbortSignal.any([signal, request.signal]),
            });
            return { content: [{ type: 'text', text: typeof result === 'string' ? result : JSON.stringify(result) }] };
          } catch (error) {
            return { isError: true, content: [{ type: 'text', text: error instanceof FixedError ? error.message : 'tool_failed' }] };
          }
        });
      }
      await mcp.connect(transport);
      await transport.handleRequest(request, response);
    } catch {
      if (!response.headersSent) response.writeHead(500);
      response.end();
    }
  });
  const close = () => { server.close(); server.closeAllConnections(); };
  // The server stops taking calls the moment the session's signal aborts, not when the connector has exited.
  signal.addEventListener('abort', close, { once: true });
  server.once('close', () => signal.removeEventListener('abort', close));
  server.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
  } catch (error) {
    signal.removeEventListener('abort', close);
    throw error;
  }
  return {
    descriptor: { type: 'http' as const, name: 'agens', url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`,
      headers: [{ name: 'Authorization', value: `Bearer ${token}` }] },
    close,
  };
}

function prompt(turns: readonly Turn[]) {
  if (turns.length === 1) return turns[0]!.content;
  // Earlier turns as a plain transcript, then the message to answer, as the API path sends them as messages.
  const earlier = turns.slice(0, -1).map(({ role, content }) => `${role === 'user' ? 'Person' : 'You'}: ${content}`);
  return `Earlier in this conversation:\n\n${earlier.join('\n\n')}\n\nAnswer this message:\n\n${turns.at(-1)!.content}`;
}

export async function planReply(options: {
  model: string; baseUrl: string; key: string; system: string; turns: readonly Turn[]; signal: AbortSignal;
  callSite: string; statePath?: string; state_path?: string; tools?: ToolSet; maxSteps?: number;
  // Called once for each model request: the prompt, and the request after each run of tool calls.
  requested?: () => void;
  trace?: Trace;
}) {
  const { model, baseUrl, key, system, turns, signal, trace } = options;
  const statePath = options.statePath ?? options.state_path;
  signal.throwIfAborted();
  // The reply is the last message after the last tool call. A run of tool calls with no text between them
  // counts as one model step, and the reply as one more.
  let chunks: string[] = [];
  let messageId: string | undefined;
  let toolRuns = 0;
  let inTools = false;
  const callIds = new Set<string>();
  const toolCalled = () => {
    chunks = [];
    messageId = undefined;
    if (!inTools) {
      toolRuns += 1;
      options.requested?.();
    }
    inTools = true;
  };
  // Every failure before the connector is running (the key, the tool server, the start, its pipes) is a setup failure.
  let server: Awaited<ReturnType<typeof serveTools>> | undefined;
  let child: ChildProcess;
  let settings: Writable;
  let signin: string;
  const codexHome = codexFolder(statePath);
  try {
    if (/[\r\n]/.test(key)) throw new FixedError('model_setup');
    // The connector knows which sign-in a model needs, and answers with a setup error when it is missing.
    signin = process.env.CLAUDE_CODE_OAUTH_TOKEN_FILE || process.env.CLAUDE_CODE_OAUTH_TOKEN ? secret('CLAUDE_CODE_OAUTH_TOKEN') : '';
    hide(signin);
    if (/[\r\n]/.test(signin)) throw new FixedError('model_setup');
    // Codex renews its own sign-in here. The bash sandbox denies this folder, even under a read path.
    if (kept(statePath)) {
      mkdirSync(codexHome, { recursive: true, mode: 0o700 });
      chmodSync(codexHome, 0o700);
    }
    server = options.tools && Object.keys(options.tools).length
      ? await serveTools(options.tools, signal, toolCalled) : undefined;
    // The connector inherits the deployment's environment directly. Pass the router settings and the sign-in
    // over a private pipe, keeping them out of the process arguments and leaving stdin to ACP.
    child = spawn('/bin/sh', ['-ec', [
      'IFS= read -r KREPIS_ROUTER_URL <&3',
      'IFS= read -r KREPIS_ROUTER_KEY <&3',
      'IFS= read -r CLAUDE_CODE_OAUTH_TOKEN <&3',
      'exec 3<&-',
      'export KREPIS_ROUTER_URL KREPIS_ROUTER_KEY CLAUDE_CODE_OAUTH_TOKEN',
      'exec krepis-agent "$1"',
    ].join('\n'), 'krepis-agent', model], {
      stdio: ['pipe', 'pipe', 'ignore', 'pipe'],
      env: { ...process.env, CODEX_HOME: codexHome, KREPIS_CALL_SITE: options.callSite,
        ...trace && { TRACEPARENT: trace.traceparent } },
    });
    // A start that fails (no shell, no permission) surfaces as a closed transport below, never as an unhandled 'error'.
    child.on('error', () => {});
    // Out of file descriptors (EMFILE, ENFILE), Node returns a child with no pipes and reports the error a tick later.
    const pipe = child.stdio?.[3] as Writable | null | undefined;
    if (!pipe || !child.stdin || !child.stdout) throw new FixedError('model_setup');
    settings = pipe;
  } catch (error) {
    server?.close();
    signal.throwIfAborted();
    throw new ModelError('model_setup', error);
  }
  settings.on('error', () => settings.destroy());
  const connectorKey = key.replace(/^sk-/, '');
  hide(connectorKey);
  settings.end(routerBase(baseUrl).replace(/\/v1$/, '') + '\n' + connectorKey + '\n' + signin + '\n');
  child.stdin.on('error', () => child.stdin!.destroy());
  const closed = once(child, 'close').then(() => undefined, () => undefined);
  let sessionId: string | undefined;
  const connection = new ClientApp()
    .onNotification('session/update', ({ params }) => {
      if (params.sessionId !== sessionId) return;
      const { update } = params;
      // Only a new call starts a step and clears the text before it; an update to a known call changes neither.
      if (update.sessionUpdate === 'tool_call' && !callIds.has(update.toolCallId)) {
        callIds.add(update.toolCallId);
        toolCalled();
      }
      if (update.sessionUpdate === 'agent_message_chunk') {
        if (update.messageId != null && update.messageId !== messageId) {
          messageId = update.messageId;
          chunks = [];
        }
        if (update.content.type !== 'text') return;
        chunks.push(update.content.text);
        // Text after a tool call answers the request that carried its result.
        trace?.sent()();
        inTools = false;
      }
    })
    .onRequest('session/request_permission', () => ({ outcome: { outcome: 'cancelled' } }))
    .connect(ndJsonStream(Writable.toWeb(child.stdin!), Readable.toWeb(child.stdout!) as unknown as ReadableStream<Uint8Array>));
  const { agent } = connection;
  const cancel = () => {
    // Write the ACP cancellation before closing the transport or sending a process signal.
    const written = sessionId ? agent.notify('session/cancel', { sessionId }) : Promise.resolve();
    void Promise.race([written, delay(250, undefined, { ref: false })])
      .catch(() => undefined).finally(() => connection.close(signal.reason));
  };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    signal.throwIfAborted();
    const hello = await agent.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
    if (server && !hello.agentCapabilities?.mcpCapabilities?.http) throw new ModelError('model_setup');
    ({ sessionId } = await agent.request('session/new', {
      cwd: process.cwd(), mcpServers: server ? [server.descriptor] : [],
      _meta: { krepis: { externalTools: true, systemPrompt: system,
        ...(options.maxSteps === undefined ? {} : { maxTurns: options.maxSteps }) } },
    }));
    options.requested?.();
    const text = prompt(turns);
    const started = Date.now();
    const result = await agent.request<PromptResponse>('session/prompt', { sessionId, prompt: [{ type: 'text', text }] });
    const reply = chunks.join('').trim();
    trace?.chat(started, [{ role: 'system', content: system }, { role: 'user', content: text }], reply);
    signal.throwIfAborted();
    if (result.stopReason === 'max_turn_requests') throw new FixedError('tool_step_limit');
    if (result.stopReason !== 'end_turn') throw new ModelError('model_invalid');
    const authors = z.array(z.object({ model: z.string(), family: z.string() })).safeParse(result._meta?.workedBy);
    if (!reply || !authors.success || authors.data.length !== 1 || !authors.data[0]?.model) {
      throw new ModelError('incomplete_router_response');
    }
    if (authors.data[0].model !== model) {
      throw new ModelError('model_setup');
    }
    return { reply, served: authors.data[0].model, steps: toolRuns + 1 };
  } catch (error) {
    const failed = error instanceof RequestError && classify(error);
    // Stopping closes the connection, so a refusal that comes at that moment is never seen.
    if (trace && (signal.aborted || failed === 'model_invalid')) trace.withheld = true;
    signal.throwIfAborted();
    if (error instanceof FixedError) throw error;
    if (failed) throw new ModelError(failed, error);
    throw new ModelError(sessionId ? 'model_down' : 'model_setup', error);
  } finally {
    signal.removeEventListener('abort', cancel);
    child.stdin!.end();
    connection.close();
    server?.close();
    await Promise.race([closed, delay(1500, undefined, { ref: false })]);
    if (child.exitCode === null && child.signalCode === null && child.pid) {
      child.kill();
      await Promise.race([closed, delay(500, undefined, { ref: false })]);
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
  }
}

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSdkMcpServer, query, tool as mcpTool } from '@anthropic-ai/claude-agent-sdk';
import type { Options, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { Tool, ToolSet } from 'ai';
import { z } from 'zod';
import { FixedError } from './errors.js';
import type { Turn } from './router.js';

// A model the router lists with this engine is answered by Anthropic's own Claude Code, through the Agent SDK,
// on whatever Claude Code sign-in the deployment gives it. Agens never reads, names or offers that sign-in.
export const CLAUDE_CODE = 'claude-code';

export type PlanReply = { reply: string | null; served: string; steps: number };
export type PlanQuery = (params: { prompt: string; options: Options }) => AsyncIterable<SDKMessage> & { close?(): void };

// The model can't be used now (its plan limit, or its sign-in): the caller takes the next model in its list.
export class PlanUnavailable extends FixedError {}

// The only variables the Claude Code process gets: its own settings and sign-in, the program path, and no telemetry
// or update traffic. Everything else in this process, the router key and Slack tokens included, stays out.
const PASSED = /^(?:CLAUDE_CODE_|ANTHROPIC_)/;
const QUIET = { DISABLE_TELEMETRY: '1', DISABLE_AUTOUPDATER: '1', DISABLE_ERROR_REPORTING: '1',
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' };

export function planEnv(home: string, base_url: string, routerKey: string, env: NodeJS.ProcessEnv = process.env) {
  const passed = Object.fromEntries(Object.entries(env).filter(([name, value]) => PASSED.test(name) && value != null));
  return { ...passed, ...QUIET, PATH: env.PATH ?? '/usr/bin:/bin', HOME: home,
    // Claude Code calls the router, which passes the sign-in on and records the call under this agent's key.
    ANTHROPIC_BASE_URL: base_url.replace(/\/v1\/?$/, ''),
    ANTHROPIC_CUSTOM_HEADERS: `x-router-key: ${routerKey}` } as Record<string, string>;
}

// One prompt: earlier turns as a transcript, then the message to answer. Claude Code takes one prompt per turn.
export function prompt(turns: readonly Turn[]): string {
  const last = turns.at(-1);
  if (!last) throw new FixedError('plan_failed');
  if (turns.length === 1) return last.content;
  const earlier = turns.slice(0, -1).map(({ role, content }) => `${role === 'user' ? 'Person' : 'You'}: ${content}`);
  return `Earlier in this conversation:\n\n${earlier.join('\n\n')}\n\nAnswer this message:\n\n${last.content}`;
}

// This agent's tools, offered to Claude Code as one in-process MCP server. Each runs exactly as on the API path.
function server(tools: ToolSet, signal: AbortSignal) {
  return createSdkMcpServer({ name: 'agens', tools: Object.entries(tools).map(([name, entry]) => {
    const definition = entry as Tool<Record<string, unknown>, unknown>;
    const schema = definition.inputSchema as unknown as z.ZodObject;
    return mcpTool(name, definition.description ?? name, schema.shape, async (args) => {
      try {
        const result = await definition.execute!(args, { toolCallId: name, messages: [], abortSignal: signal });
        return { content: [{ type: 'text' as const, text: typeof result === 'string' ? result : JSON.stringify(result) }] };
      } catch (error) {
        return { isError: true, content: [{ type: 'text' as const, text: error instanceof FixedError ? error.message : 'tool_failed' }] };
      }
    });
  }) });
}

// Answer with Claude Code: its own tools off, this agent's tools as the only ones, no settings or sessions read or
// kept. A plan limit ends the turn at once, never waits for the reset, and throws PlanUnavailable.
export async function planReply(params: {
  model: string; system: string; turns: readonly Turn[]; signal: AbortSignal; env: (home: string) => Record<string, string>;
  tools?: ToolSet; max_steps?: number; run?: PlanQuery;
}): Promise<PlanReply> {
  const home = mkdtempSync(join(tmpdir(), 'agens-plan-'));
  const abort = new AbortController();
  const stop = () => abort.abort();
  params.signal.addEventListener('abort', stop, { once: true });
  const tools = params.tools ?? {};
  const names = Object.keys(tools).map((name) => `mcp__agens__${name}`);
  const run = params.run ?? (query as unknown as PlanQuery);
  try {
    const messages = run({ prompt: prompt(params.turns), options: {
      model: params.model, systemPrompt: params.system, tools: [], allowedTools: names, permissionMode: 'dontAsk',
      mcpServers: names.length > 0 ? { agens: server(tools, abort.signal) } : {}, strictMcpConfig: true,
      settingSources: [], persistSession: false, maxTurns: (params.max_steps ?? 0) + 1, cwd: home,
      env: params.env(home), abortController: abort,
    } as Options });
    for await (const message of messages) {
      if (message.type === 'rate_limit_event' && message.rate_limit_info.status === 'rejected') {
        throw new PlanUnavailable('plan_limit');
      }
      if (message.type === 'system' && 'usage_limit' in message && message.usage_limit) throw new PlanUnavailable('plan_limit');
      if (message.type === 'assistant' && message.error) {
        throw message.error === 'rate_limit' ? new PlanUnavailable('plan_limit')
          : ['authentication_failed', 'oauth_org_not_allowed', 'account_on_hold', 'billing_error'].includes(message.error)
            ? new PlanUnavailable('plan_signin_failed') : new FixedError('plan_failed');
      }
      if (message.type !== 'result') continue;
      if (message.subtype === 'error_max_turns') throw new FixedError('tool_step_limit');
      if (message.subtype !== 'success' || message.is_error) {
        throw message.api_error_status === 429 ? new PlanUnavailable('plan_limit') : new FixedError('plan_failed');
      }
      return { reply: message.result.trim() || null, served: params.model, steps: message.num_turns };
    }
    throw new FixedError('plan_failed');
  } finally {
    params.signal.removeEventListener('abort', stop);
    abort.abort();
    rmSync(home, { recursive: true, force: true });
  }
}

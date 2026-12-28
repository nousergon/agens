import { spawn } from 'node:child_process';
import { chmodSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { secret } from './config.js';
import type { Config } from './config.js';
import { FixedError } from './errors.js';
import type { Turn } from './router.js';

type PlanResult = {
  reply: string | null;
  served: string | null;
  headers?: Record<string, string>;
  steps?: number;
};

type Connector = 'claude' | 'codex';
type PlanReply = Promise<PlanResult> & ((...args: unknown[]) => Promise<PlanResult>);

// Plan models run through a subscription connector instead of the router. A model id names
// the connector either directly or beside a `plan` marker.
export function isPlanModel(model: string): boolean {
  const name = model.toLowerCase();
  if (name === 'claude' || name === 'codex') return true;
  if (!name.includes('claude') && !name.includes('codex')) return false;
  return name.includes('plan') || /^(?:claude|codex)[:/]/.test(name);
}

function connectorFor(model: string): Connector | null {
  const name = model.toLowerCase();
  if (name.includes('claude')) return 'claude';
  if (name.includes('codex')) return 'codex';
  if (isPlanModel(model)) return 'claude';
  return null;
}

function modelName(model: string): string {
  return model.replace(/^(?:plan[:/-])?(?:claude|codex)(?:-plan)?[:/-]/i, '').replace(/^plan[:/-]/i, '') || model;
}

function isConfig(value: unknown): value is Config {
  return typeof value === 'object' && value !== null && 'state_path' in value && 'router' in value;
}

function isTurnList(value: unknown): value is readonly Turn[] {
  return Array.isArray(value) && value.every((turn) => typeof turn === 'object' && turn !== null
    && 'role' in turn && 'content' in turn && typeof turn.content === 'string');
}

function isSignal(value: unknown): value is AbortSignal {
  return typeof value === 'object' && value !== null && 'aborted' in value
    && typeof (value as { addEventListener?: unknown }).addEventListener === 'function';
}

function parseArgs(args: readonly unknown[]) {
  const config = args.find(isConfig);
  const strings = args.filter((arg): arg is string => typeof arg === 'string');
  const model = strings.find((text) => connectorFor(text) !== null) ?? strings[0] ?? '';
  const role = strings.find((text) => text !== model) ?? '';
  const turns = args.find(isTurnList) ?? [];
  const signal = args.find(isSignal) ?? new AbortController().signal;
  return { config, model, role, turns, signal };
}

function promptFor(role: string, turns: readonly Turn[]): string {
  if (turns.length === 0) return role;
  const conversation = turns.map(({ role: speaker, content }) =>
    `${speaker === 'assistant' ? 'Assistant' : 'User'}: ${content}`).join('\n\n');
  return role ? `${role}\n\n${conversation}` : conversation;
}

function parseOutput(stdout: string, model: string): PlanResult {
  const text = stdout.trim();
  let reply: string | null = text || null;
  let served = model;
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === 'object' && parsed !== null) {
      const row = parsed as Record<string, unknown>;
      const candidate = row.reply ?? row.result ?? row.text ?? row.output;
      if (typeof candidate === 'string') reply = candidate.trim() || null;
      if (typeof row.model === 'string' && row.model) served = row.model;
      if (typeof row.served === 'string' && row.served) served = row.served;
    }
  } catch {
    // A plain text reply is the connector's output.
  }
  return { reply, served, steps: 1 };
}

async function execute(config: Config, model: string, role: string, turns: readonly Turn[], signal: AbortSignal) {
  const connector = connectorFor(model);
  if (!connector) throw new FixedError('model_setup');

  let signin = '';
  if (connector === 'claude') {
    try {
      signin = secret('CLAUDE_CODE_OAUTH_TOKEN');
    } catch (error) {
      throw new FixedError('model_setup', error);
    }
  }

  let codexHome: string | undefined;
  if (connector === 'codex') {
    codexHome = join(dirname(config.state_path), 'codex');
    try {
      mkdirSync(codexHome, { recursive: true, mode: 0o700 });
      chmodSync(codexHome, 0o700);
    } catch (error) {
      throw new FixedError('model_setup', error);
    }
  }

  let routerKey = '';
  try {
    routerKey = secret(config.router.key_env);
  } catch {
    routerKey = '';
  }

  const args = connector === 'claude'
    ? ['claude', '--print', '--model', modelName(model)]
    : ['codex', 'exec', '--model', modelName(model)];
  const script = [
    'IFS= read -r agens_model || true',
    'IFS= read -r agens_router_key || true',
    'IFS= read -r agens_signin || true',
    ...(connector === 'claude' ? ['export CLAUDE_CODE_OAUTH_TOKEN="$agens_signin"'] : []),
    ...(routerKey ? ['export AGENS_ROUTER_KEY="$agens_router_key"'] : []),
    'exec "$@"',
  ].join('\n');
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (codexHome) env.CODEX_HOME = codexHome;

  const child = spawn('/bin/bash', ['-c', script, 'agens-plan', ...args], {
    env, stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stdin.on('error', () => {});
  child.stdin.end(`${model}\n${routerKey}\n${signin}\n${promptFor(role, turns)}`);

  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
  const kill = () => { try { child.kill('SIGKILL'); } catch { /* already gone */ } };
  signal.addEventListener('abort', kill, { once: true });
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    if (signal.aborted) throw signal.reason ?? new Error('aborted');
    if (code !== 0) throw new FixedError('model_setup', new Error(stderr.trim() || `exit ${code}`));
    return parseOutput(stdout, model);
  } catch (error) {
    if (error instanceof FixedError) throw error;
    throw new FixedError('model_setup', error);
  } finally {
    signal.removeEventListener('abort', kill);
  }
}

// Runs one plan model through its connector. The returned value is both a promise of the
// reply and, as router() uses it, a function taking the conversation's turns and signal.
export function planReply(...initial: unknown[]): PlanReply {
  const run = (...more: unknown[]) => {
    const { config, model, role, turns, signal } = parseArgs([...initial, ...more]);
    if (!config) return Promise.reject(new FixedError('model_setup'));
    return execute(config, model, role, turns, signal);
  };
  const reply = ((...more: unknown[]) => run(...more)) as PlanReply;
  reply.then = (onfulfilled, onrejected) => run().then(onfulfilled, onrejected);
  reply.catch = (onrejected) => run().catch(onrejected);
  reply.finally = (onfinally) => run().finally(onfinally);
  return reply;
}

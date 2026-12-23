import { spawn } from 'node:child_process';
import { mkdirSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import type { Readable } from 'node:stream';
import { SandboxManager } from '@anthropic-ai/sandbox-runtime';
import { tool } from 'ai';
import type { ToolSet } from 'ai';
import { z } from 'zod';
import { secret } from './config.js';
import type { Config } from './config.js';
import { FixedError, failure } from './errors.js';
import { log } from './runtime.js';

type Settings = NonNullable<Config['bash']>;

// Bytes kept of each stream; the rest is read and dropped, and the run is marked truncated.
export const OUTPUT_CAP = 16 * 1024;

// A run killed by its timeout or by the event's deadline has no exit code.
export type Run = { exit: number | null; stdout: string; stderr: string; truncated: boolean; timed_out: boolean };
export type Executor = { run(command: string, signal: AbortSignal): Promise<Run>; close(): Promise<void> };
export type Toolbox = { tools(event_id?: string): ToolSet; max_steps: number; close(): Promise<void> };

// The one tool. Its output is untrusted text that goes back to the model and nowhere else. The log line
// carries the exit code, duration and truncation, never the command or its output.
export function toolbox(executor: Executor, max_steps: number): Toolbox {
  return {
    max_steps,
    close: () => executor.close(),
    tools: (event_id) => ({
      bash: tool({
        description: 'Run a bash script in this agent\'s sandbox. The working directory persists between calls; '
          + 'the rest of the filesystem is read-only. Only allow-listed hosts are reachable. stdout and stderr '
          + `are each cut at ${OUTPUT_CAP} bytes.`,
        inputSchema: z.object({ command: z.string().min(1) }),
        execute: async ({ command }, { abortSignal }) => {
          const started = performance.now();
          const line = (run: Pick<Run, 'exit' | 'truncated'>, outcome: string) => ({ event: 'tool_call', event_id,
            tool: 'bash', exit: run.exit, ms: Math.round(performance.now() - started), truncated: run.truncated, outcome });
          try {
            const run = await executor.run(command, abortSignal ?? new AbortController().signal);
            log.info(line(run, run.timed_out ? 'timeout' : run.exit === 0 ? 'ok' : 'failed'));
            return run;
          } catch (error) {
            log.info({ ...line({ exit: null, truncated: false }, 'error'), ...failure(error) });
            throw new FixedError('bash_run_failed', error);
          }
        },
      }),
    }),
  };
}

function capture(stream: Readable) {
  const chunks: Buffer[] = [];
  let size = 0;
  let truncated = false;
  stream.on('data', (chunk: Buffer) => {
    const kept = chunk.subarray(0, OUTPUT_CAP - size);
    chunks.push(kept);
    size += kept.length;
    truncated ||= kept.length < chunk.length;
  });
  return { truncated: () => truncated, text: () => Buffer.concat(chunks).toString('utf8') };
}

// Files this process reads that hold credentials or private state. None is readable or writable in the
// sandbox, even under a read path: every `*_FILE` credential, the role files, the database and health file.
function runtimeFiles(config: Config) {
  const credentials = Object.entries(process.env).filter(([name]) => name.endsWith('_FILE')).map(([, path]) => path);
  const state = ['', '-wal', '-shm', '-journal'].map((suffix) => config.state_path + suffix);
  return [...credentials, ...state, config.context_path, config.policy_context_path, config.health_path]
    .filter((path) => path !== undefined && path !== '').map((path) => ({ path: resolve(path!), literal: true as const }));
}

// Private ranges an allowed name may not resolve to when the proxy dials it, beside the runtime's own denied set
// (loopback, link-local and so instance metadata, the host's own addresses): the box's other services live there.
const PRIVATE = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '100.64.0.0/10', 'fc00::/7'];

// What stopped the sandbox's start, as a fixed class of a message from the runtime or bubblewrap (no command ran).
const CAUSES: [RegExp, string][] = [
  [/bwrap\)? not (installed|executable)/, 'bubblewrap_missing'], [/socat not/, 'socat_missing'],
  [/ripgrep .* not found/, 'ripgrep_missing'], [/CAP_SETFCAP|uid map/i, 'uid_map_refused'],
  [/new namespace|unshare/i, 'namespace_refused'], [/mount proc/i, 'proc_mount_refused'],
  [/\/proc\/\d+\/fd/, 'args_profile_refused'], [/\/proc/, 'proc_path_refused'],
  [/RTM_NEWADDR|loopback/i, 'loopback_refused'], [/seccomp/i, 'seccomp_failed'],
  [/Permission denied|Operation not permitted/, 'permission_denied'], [/No such file/, 'file_missing'],
];
const cause = (message: string) => CAUSES.find(([pattern]) => pattern.test(message))?.[1] ?? 'other';

// Anthropic's sandbox-runtime: bubblewrap namespaces (user, PID, mount, network) with a seccomp filter. The
// sandbox's HTTPS_PROXY is the runtime's proxy in this process, its only way out: it admits only allow_hosts,
// logs each refusal, and dials directly, or through the agent's own HTTPS_PROXY when one is set.
export async function sandbox(config: Config, settings: Settings): Promise<Executor> {
  const proxy = process.env.HTTPS_PROXY;
  mkdirSync(settings.workdir, { recursive: true, mode: 0o700 });
  const workdir = realpathSync(settings.workdir);
  // The seccomp helper runs inside the namespace, so its directory must stay readable there.
  const runtimeRoot = dirname(createRequire(import.meta.url).resolve('@anthropic-ai/sandbox-runtime/package.json'));
  const denied = runtimeFiles(config);
  const run = async (command: string, signal: AbortSignal): Promise<Run> => {
    const env = { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: workdir, LANG: 'C.UTF-8',
      ...Object.fromEntries(Object.entries(settings.env).map(([name, from]) => [name, secret(from)])) };
    const script = `ulimit -v ${settings.memory_mb * 1024} || exit 125\n${command}`;
    const { argv: [shell, ...args] } = await SandboxManager.wrapWithSandboxArgv(script, '/bin/bash', undefined, signal,
      workdir);
    const child = spawn(shell!, args, { cwd: workdir, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const [stdout, stderr] = [capture(child.stdout), capture(child.stderr)];
    let timed_out = false;
    // The process group holds bubblewrap; its PID namespace ends with it.
    const kill = () => { try { process.kill(-child.pid!, 'SIGKILL'); } catch { /* already gone */ } };
    const timer = setTimeout(() => { timed_out = true; kill(); }, settings.timeout_s * 1000);
    signal.addEventListener('abort', kill, { once: true });
    try {
      const exit = await new Promise<number | null>((done, fail) => child.once('error', fail).once('close', done));
      return { exit, stdout: stdout.text(), stderr: stderr.text(), truncated: stdout.truncated() || stderr.truncated(),
        timed_out };
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', kill);
      SandboxManager.cleanupAfterCommand();
    }
  };
  let step = 'dependencies';
  let exit: number | null | undefined;
  let reason = 'other';
  try {
    const missing = SandboxManager.checkDependencies().errors;
    if (missing.length > 0) {
      reason = cause(missing.join('\n'));
      throw new Error('dependencies');
    }
    const policy = (sockets: string[]) => ({
      network: { allowedDomains: settings.allow_hosts, deniedDomains: [], deniedResolvedAddresses: PRIVATE,
        ...(proxy ? { parentProxy: { http: proxy, https: proxy, noProxy: '' } } : {}) },
      filesystem: { denyRead: ['/', ...denied], allowRead: [...settings.read_paths, workdir, join(runtimeRoot, 'vendor'),
        ...sockets.map((path) => ({ path, literal: true as const }))], allowWrite: [workdir], denyWrite: denied },
    });
    // Asked only for a host no list decides, which the allow-list denies; the line names the host, never a path.
    step = 'initialize';
    await SandboxManager.initialize(policy([]), async ({ host, port }) => {
      log.info({ event: 'egress_refused', tool: 'bash', host, port });
      return false;
    });
    // The proxy bridge sockets live in the temporary directory, which the read deny on `/` would cover.
    SandboxManager.updateConfig(policy([SandboxManager.getLinuxHttpSocketPath(), SandboxManager.getLinuxSocksSocketPath()]
      .filter((path) => path !== undefined)));
    // Refuse the start, rather than the first call, where namespaces or a fresh /proc are not allowed.
    step = 'probe';
    const probe = await run('true', AbortSignal.timeout(30_000));
    exit = probe.exit;
    if (exit !== 0) {
      reason = cause(probe.stderr);
      throw new Error('probe');
    }
  } catch (error) {
    if (step === 'initialize' && error instanceof Error) reason = cause(error.message);
    // The step, the probe's exit code and a fixed class of the runtime's own message: never a path or its text.
    log.error({ event: 'bash_sandbox_unavailable', step, exit, reason, ...failure(error) });
    await SandboxManager.reset();
    throw error instanceof FixedError ? error : new FixedError('bash_sandbox_unavailable', error);
  }
  return { run, close: () => SandboxManager.reset() };
}

export async function connect(config: Config): Promise<Toolbox | undefined> {
  if (!config.bash) return undefined;
  return toolbox(await sandbox(config, config.bash), config.bash.max_steps);
}

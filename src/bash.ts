import { spawn } from 'node:child_process';
import { mkdirSync, realpathSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import type { Readable } from 'node:stream';
import { SandboxManager } from '@anthropic-ai/sandbox-runtime';
import { tool } from 'ai';
import type { ToolSet } from 'ai';
import { z } from 'zod';
import { codexFolder, secret } from './config.js';
import type { Config } from './config.js';
import { FixedError, failure } from './errors.js';
import { installationToken } from './github.js';
import { log } from './runtime.js';
import { noteTool } from './wiki.js';
import { reportTool } from './report.js';

type Settings = NonNullable<Config['bash']>;

// Bytes kept of each stream; the rest is read and dropped, and the run is marked truncated.
const OUTPUT_CAP = 16 * 1024;

// A run killed by its timeout or by the event's deadline has no exit code.
// `github_token: 'unavailable'` marks a call that ran without the App's token because minting it failed.
export type Run = { exit: number | null; stdout: string; stderr: string; truncated: boolean; timed_out: boolean;
  github_token?: 'unavailable' };
export type Executor = { run(command: string, signal: AbortSignal, event_id?: string): Promise<Run>; close(): Promise<void> };
export type Toolbox = { tools(event_id?: string, requester?: string): ToolSet; max_steps: number; close(): Promise<void>;
  failures(now?: number): ToolFailures;
  // A command the program itself runs in the same sandbox, never one the model wrote.
  exec(command: string, signal: AbortSignal): Promise<Run> };
// Calls the tool itself could not run (the sandbox failed, or no GitHub token), in the last FAILURE_WINDOW_S.
// A command that exits non-zero or times out is a result for the model, not a tool failure.
type ToolFailures = { failed: number; window_s: number; last?: string };
export const FAILURE_WINDOW_S = 3600;

// Tool output is untrusted text sent to the model and recorded in lead traces. The log line
// carries the exit code, duration and truncation, never the command or its output.
export function toolbox(executor: Executor, max_steps: number, extra: ToolSet = {}, clock = () => Date.now()): Toolbox {
  const failed: { at: number; reason: string }[] = [];
  const recent = (now: number) => {
    while (failed.length > 0 && now - failed[0]!.at > FAILURE_WINDOW_S * 1000) failed.shift();
    return failed;
  };
  return {
    max_steps,
    close: () => executor.close(),
    exec: (command, signal) => executor.run(command, signal),
    failures: (now = clock()) => {
      const kept = recent(now);
      return { failed: kept.length, window_s: FAILURE_WINDOW_S, ...kept.length > 0 && { last: kept.at(-1)!.reason } };
    },
    tools: (event_id) => ({
      ...extra,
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
            const run = await executor.run(command, abortSignal ?? new AbortController().signal, event_id);
            log.info({ ...line(run, run.timed_out ? 'timeout' : run.exit === 0 ? 'ok' : 'failed'),
              ...run.github_token && { github_token: run.github_token } });
            // The command ran, but GitHub would not give a token: that still counts as a tool failure.
            if (run.github_token) {
              const at = clock();
              recent(at).push({ at, reason: 'github_token_failed' });
            }
            return run;
          } catch (error) {
            log.info({ ...line({ exit: null, truncated: false }, 'error'), ...failure(error) });
            // The reason is a fixed code: a token failure keeps its own, anything else is bash_run_failed.
            const reason = error instanceof FixedError ? error.message : 'bash_run_failed';
            const at = clock();
            recent(at).push({ at, reason });
            throw new FixedError('bash_run_failed', error);
          }
        },
      }),
    }),
  };
}

// The kept prefix is copied into one buffer of the cap's size, so no chunk's backing memory outlives its event;
// past the cap each chunk is still read, so the child never blocks, and dropped.
export function capture(stream: Readable) {
  const kept = Buffer.alloc(OUTPUT_CAP);
  let size = 0;
  let truncated = false;
  stream.on('data', (chunk: Buffer) => {
    const copied = chunk.copy(kept, size);
    size += copied;
    truncated ||= copied < chunk.length;
  });
  return { truncated: () => truncated, text: () => kept.subarray(0, size).toString() };
}

// What this process reads that holds credentials, configuration or private state. None is readable in the sandbox,
// even under a read path: every `*_FILE` credential, the config file, the role, job and wiki prompt files and the
// directories that hold them, Codex's sign-in folder, the database and the health file. The files are not writable either.
function runtimeFiles(config: Config, configPath: string) {
  const literal = (paths: (string | undefined)[]) => paths.filter((path) => path !== undefined && path !== '')
    .map((path) => ({ path: resolve(path!), literal: true as const }));
  const credentials = Object.entries(process.env).filter(([name]) => name.endsWith('_FILE')).map(([, path]) => path);
  const state = ['', '-wal', '-shm', '-journal'].map((suffix) => config.state_path + suffix);
  const sources = [configPath, config.context_path, config.policy_context_path,
    ...Object.values(config.jobs ?? {}).map((job) => job.prompt_path), config.wiki?.prompt_path];
  const files = literal([...credentials, ...state, ...sources, config.health_path]);
  const directories = literal([codexFolder(config.state_path), ...sources.map((path) => path && dirname(resolve(path)))]);
  return { files, directories };
}

// Private ranges an allowed name may not resolve to when the proxy dials it, beside the runtime's own denied set
// (loopback, link-local and so instance metadata, the host's own addresses): the box's other services live there.
const PRIVATE = ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '100.64.0.0/10', 'fc00::/7'];

// What stopped the sandbox's start, as a fixed class of a message from the runtime or bubblewrap (no command ran).
const CAUSES = [
  [/bwrap\)? not (installed|executable)/, 'bubblewrap_missing'], [/socat not/, 'socat_missing'],
  [/ripgrep .* not found/, 'ripgrep_missing'], [/CAP_SETFCAP|uid map/i, 'uid_map_refused'],
  [/setgroups|uid_map|gid[ _]map|nested userns/, 'nested_userns_refused'], [/new (?:[a-z]+ )?namespace|user namespace|unshare/i, 'namespace_refused'], [/mount(?:ing)?\W*\/?proc/i, 'proc_mount_refused'],
  [/\/proc\/\d+\/fd/, 'args_profile_refused'], [/\/proc/, 'proc_path_refused'],
  [/RTM_NEWADDR|loopback/i, 'loopback_refused'], [/seccomp/i, 'seccomp_failed'],
  [/Permission denied|Operation not permitted/, 'permission_denied'], [/No such file|not found/i, 'file_missing'],
] as const;
export const cause = (message: string) => CAUSES.find(([pattern]) => pattern.test(message))?.[1] ?? 'other';

type SandboxStep = 'dependencies' | 'initialize' | 'probe' | 'proxy';
type SandboxReason = ReturnType<typeof cause> | 'agent_proxy_set' | 'proxy_unreachable';
export type SandboxDetail = `${SandboxStep}, ${SandboxReason}`;

export class SandboxUnavailable extends FixedError {
  constructor(readonly step: SandboxStep, readonly reason: SandboxReason, cause: unknown) {
    super('bash_sandbox_unavailable', cause);
  }
}

// A message that matches no cause is logged so the next one can be named, without any path. bubblewrap and the runtime
// write `<what failed> <path>: <system error>`: everything from the first "/" up to the last ": " after it is dropped,
// so a path with spaces or colons inside cannot survive in part, and any IPv4 address left is replaced.
export const unmatched = (message: string) => {
  const line = (message.split('\n').find((text) => text.trim()) ?? '').trim();
  const slash = line.indexOf('/');
  const error = slash < 0 ? -1 : line.lastIndexOf(': ');
  const kept = slash < 0 ? line
    : `${line.slice(0, slash).trimEnd()} <path>${error > slash && !line.slice(error).includes('/') ? line.slice(error) : ''}`;
  return kept.replace(/\d{1,3}(\.\d{1,3}){3}/g, '<address>').slice(0, 160);
};

// An agent behind its own proxy would dial allowed hosts through it, where the runtime checks no resolved address.
const PROXY_VARIABLES = ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy'];

// A refused connection as the runtime records it: `deny network-outbound <host>:<port> (<reason>)`. Only the fixed
// rule is logged: the host and port are whatever the command asked for.
const refusal = (line: string) => {
  const why = / \((.*)\)$/.exec(line)?.[1] ?? '';
  return why.includes('allow list') ? 'allow_list' : why.includes('address') ? 'resolved_address' : 'other';
};

// Anthropic's sandbox-runtime: bubblewrap namespaces (user, PID, mount, network) with a seccomp filter. The
// sandbox's HTTPS_PROXY is the runtime's proxy in this process, its only way out: it admits only allow_hosts on
// port 443, dials them directly, and refuses a name that resolves to loopback, link-local, this host or a private
// range. Each refusal is logged under the event whose call made it.
export async function sandbox(config: Config, settings: Settings, configPath: string,
                              hide?: (value: string) => void): Promise<Executor> {
  mkdirSync(settings.workdir, { recursive: true, mode: 0o700 });
  const workdir = realpathSync(settings.workdir);
  // The seccomp helper runs inside the namespace, so its directory must stay readable there.
  const runtimeRoot = dirname(createRequire(import.meta.url).resolve('@anthropic-ai/sandbox-runtime/package.json'));
  const denied = runtimeFiles(config, configPath);
  const run = async (command: string, signal: AbortSignal, event_id?: string, record = true,
    minted: Record<string, string> = {}): Promise<Run> => {
    const credentials = { ...Object.fromEntries(Object.entries(settings.env).map(([name, from]) => [name, secret(from)])), ...minted };
    if (hide) Object.values(credentials).forEach(hide);
    const env = { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: workdir, LANG: 'C.UTF-8', ...credentials };
    const script = `ulimit -v ${settings.memory_mb * 1024} || exit 125\n${command}`;
    // The runtime records each refused connection under this call's key.
    const commandId = randomBytes(16).toString('base64url');
    const { argv: [shell, ...args] } = await SandboxManager.wrapWithSandboxArgv(script, '/bin/bash', undefined, signal,
      workdir, { commandId });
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
      for (const { line } of record ? SandboxManager.getSandboxViolationStore().getViolationsForCommand(commandId) : []) {
        if (line.startsWith('deny network-outbound ')) log.info({ event: 'egress_refused', event_id, rule: refusal(line) });
      }
      SandboxManager.cleanupAfterCommand();
    }
  };
  // A model's call gets the App's token; the start probes run without one, so a missing App never blocks the start.
  const app = settings.github_app;
  const token = app && installationToken(app);
  // A token that cannot be minted (GitHub unreachable, or the App refused) does not stop the call: the command runs
  // without it, so work that needs no GitHub goes on, and a command that needs it fails on its own as unauthenticated.
  const call = async (command: string, signal: AbortSignal, event_id?: string): Promise<Run> => {
    if (!app || !token) return run(command, signal, event_id, true, {});
    let minted: string;
    try {
      minted = await token();
    } catch (error) {
      log.info({ event: 'github_token_failed', event_id, ...failure(error) });
      return { ...await run(command, signal, event_id, true, {}), github_token: 'unavailable' };
    }
    return run(command, signal, event_id, true, { [app.target]: minted });
  };
  let step: SandboxStep = 'dependencies';
  let exit: number | null | undefined;
  let reason: SandboxReason = 'other';
  let said = '';
  try {
    if (PROXY_VARIABLES.some((name) => process.env[name])) {
      reason = 'agent_proxy_set';
      throw new FixedError('bash_proxy_set');
    }
    const missing = SandboxManager.checkDependencies().errors;
    if (missing.length > 0) {
      said = missing.join('\n');
      reason = cause(said);
      throw new Error('dependencies');
    }
    const policy = (sockets: string[]) => ({
      network: { allowedDomains: settings.allow_hosts.map((host) => `${host}:443`), deniedDomains: [],
        deniedResolvedAddresses: PRIVATE, strictAllowlist: true },
      filesystem: { denyRead: ['/', ...denied.files, ...denied.directories], allowRead: [...settings.read_paths, workdir,
        join(runtimeRoot, 'vendor'), ...sockets.map((path) => ({ path, literal: true as const }))], allowWrite: [workdir],
        denyWrite: denied.files },
    });
    step = 'initialize';
    await SandboxManager.initialize(policy([]));
    // The proxy bridge sockets live in the temporary directory, which the read deny on `/` would cover.
    SandboxManager.updateConfig(policy([SandboxManager.getLinuxHttpSocketPath(), SandboxManager.getLinuxSocksSocketPath()]
      .filter((path) => path !== undefined)));
    // Refuse the start, rather than the first call, where namespaces or a fresh /proc are not allowed.
    step = 'probe';
    const probe = await run('true', AbortSignal.timeout(30_000));
    exit = probe.exit;
    if (exit !== 0) {
      said = probe.stderr;
      reason = cause(said);
      throw new Error('probe');
    }
    // With hosts allowed, the proxy must answer: a host filter that drops loopback traffic would otherwise leave each
    // call to time out. With none, the sandbox has no use for it.
    if (settings.allow_hosts.length === 0) return { run: call, close: () => SandboxManager.reset() };
    step = 'proxy';
    const answer = await run('curl -sS --connect-timeout 2 -m 2 -o /dev/null -w "%{http_connect}" https://start-probe.invalid',
      AbortSignal.timeout(30_000), undefined, false);
    exit = answer.exit;
    if (answer.stdout !== '403') {
      reason = 'proxy_unreachable';
      throw new Error('proxy');
    }
  } catch (error) {
    if (step === 'initialize' && error instanceof Error) {
      said = error.message;
      reason = cause(said);
    }
    // The step, the probe's exit code and a fixed class of the runtime's own message: never a path.
    log.error({ event: 'bash_sandbox_unavailable', step, exit, reason,
      ...(reason === 'other' && unmatched(said) ? { unmatched: unmatched(said) } : {}), ...failure(error) });
    await SandboxManager.reset();
    throw error instanceof FixedError ? error : new SandboxUnavailable(step, reason, error);
  }
  return { run: call, close: () => SandboxManager.reset() };
}

export async function connect(config: Config, configPath: string, hide?: (value: string) => void): Promise<Toolbox | undefined> {
  if (!config.bash) return undefined;
  const held = () => Object.values(config.bash!.env).map((from) => secret(from));
  return toolbox(await sandbox(config, config.bash, configPath, hide), config.bash.max_steps, {
    ...config.wiki ? noteTool(config.wiki, held) : {},
    ...config.reports ? reportTool(config, held) : {},
  });
}

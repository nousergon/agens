import process from 'node:process';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { actCommand } from './act.js';
import { connect } from './bash.js';
import { forJob, loadConfig, loadRole, refuseReadableWriteToken } from './config.js';
import type { Config } from './config.js';
import { FixedError, failure } from './errors.js';
import { evaluate } from './eval.js';
import { publishCommand } from './expert.js';
import { Health } from './health.js';
import { job, loadJob } from './job.js';
import { catalog, router } from './router.js';
import { log, Runtime } from './runtime.js';
import { outbox, script } from './script.js';
import { jobSlack, slack, webClient } from './slack.js';
import { State } from './state.js';
import { Fires, lead } from './lead.js';
import { leadRun } from './lead-run.js';
import { sharedNotes, wiki } from './wiki.js';

function required(flag: string | boolean | undefined): string {
  if (typeof flag !== 'string' || !flag) throw new FixedError('missing_argument');
  return flag;
}

async function main() {
  process.umask(0o077);
  if (process.argv[2] === 'wiki' && process.argv[3] === 'publish-expert') {
    if (!publishCommand(process.argv.slice(4))) process.exitCode = 1;
    return;
  }
  if (process.argv[2] === 'wiki') {
    if (!await wiki(process.argv.slice(3))) process.exitCode = 1;
    return;
  }
  // `agens lead run --config X --fire ID` runs a model, so it shares the setup below; the other lead commands don't.
  const leadRunCall = process.argv[2] === 'lead' && process.argv[3] === 'run';
  if (process.argv[2] === 'lead' && !leadRunCall) {
    if (!await lead(process.argv.slice(3))) process.exitCode = 1;
    return;
  }
  const [command, ...args] = leadRunCall ? ['lead-run', ...process.argv.slice(4)] : process.argv.slice(2);
  if (!['serve', 'script', 'job', 'eval', 'act', 'lead-run'].includes(command!)) throw new FixedError('invalid_command');
  const { values } = parseArgs({ args, options: { config: { type: 'string' },
    ...(command === 'script' ? {
      events: { type: 'string' }, outbox: { type: 'string' }, results: { type: 'string' },
      'deadline-seconds': { type: 'string' },
    } as const : {}),
    ...(command === 'job' ? { job: { type: 'string' }, 'run-id': { type: 'string' } } as const : {}),
    ...(command === 'lead-run' ? { fire: { type: 'string' } } as const : {}),
    ...(command === 'eval' ? { questions: { type: 'string' }, results: { type: 'string' }, models: { type: 'string' } } as const : {}),
  } });
  const configPath = required(values.config);
  const loaded = loadConfig(configPath);
  // Each lead run gets its own sandbox folder, so two live runs, or a run and the teammate's own requests, never
  // share a clone. The fire id is checked before it names a folder.
  const fireId = command === 'lead-run' ? required(values.fire) : undefined;
  if (fireId !== undefined && !/^[0-9a-f]{16}$/.test(fireId)) throw new FixedError('unknown_fire');
  const config: Config = command === 'job' ? forJob(loaded, required(values.job))
    : fireId !== undefined ? forLeadRun(loaded, fireId) : loaded;
  if (command === 'act') {
    if (!await actCommand(config)) process.exitCode = 1;
    return;
  }
  refuseReadableWriteToken(config);
  const role = loadRole(config);
  if (command === 'eval') {
    const toolbox = await connect(config, configPath);
    try {
      await evaluate(config, role, toolbox, required(values.questions), required(values.results),
        typeof values.models === 'string' ? values.models.split(',') : undefined);
    } finally {
      await toolbox?.close();
    }
    return;
  }
  const spec = command === 'job' ? loadJob(config, required(values.job), required(values['run-id'])) : undefined;
  const state = new State(config);
  const toolbox = await connect(config, configPath).catch((error: unknown) => { state.close(); throw error; });
  try {
    const models = catalog(config);
    // The day's notes from every teammate, read for each request.
    const shared = config.wiki;
    // A lead run uses its configured model alone, never the teammate's pick.
    const pick = command === 'lead-run' ? () => null : () => state.getPick()?.model ?? null;
    const answer = router(config, role, pick, () => models.pickable, toolbox,
      shared ? () => sharedNotes(shared) : undefined);
    if (command === 'lead-run') {
      if (!toolbox) throw new FixedError('leads_not_configured');
      const fires = new Fires(config.state_path);
      try {
        if (!await leadRun(config, fires, state, answer, toolbox, fireId!)) process.exitCode = 1;
      } finally {
        fires.close();
      }
    } else if (spec) {
      // Exit 1 unless the post is delivered, now or by an earlier run, so the timer's OnFailure fires.
      const result = await job(config, state, answer, jobSlack(webClient(config)), spec, AbortSignal.timeout(spec.timeout_s * 1000));
      if (result.status !== 'delivered') process.exitCode = 1;
    } else if (command === 'serve') {
      const health = config.health_path
        ? new Health(config.health_path, config, state, models, toolbox) : undefined;
      const transport = slack(config, state, models, (connected) => { if (health) health.connected = connected; });
      health?.start(20);
      const runtime = new Runtime(config, state, answer, transport.send, transport.history, transport.offer, true);
      // End each running request with a plain notice, stop the sandbox's proxy, then let the signal take its
      // default course.
      for (const signal of ['SIGTERM', 'SIGINT'] as const) {
        process.once(signal, () => {
          void runtime.stop().finally(() => (toolbox?.close() ?? Promise.resolve())
            .finally(() => process.kill(process.pid, signal)));
        });
      }
      await transport.start(runtime);
      // Answer what a stopped process left, then retry any notice that failed to send, every five minutes.
      await runtime.recover();
      setInterval(() => { void runtime.recover(); }, 300_000).unref();
      return;
    } else {
      // Script events are never threaded; there is no earlier thread to read.
      const runtime = new Runtime(config, state, answer, outbox(required(values.outbox)), async () => []);
      await script(runtime, config, required(values.events), required(values.results), Number(values['deadline-seconds']));
    }
  } catch (error) {
    state.close();
    await toolbox?.close();
    throw error;
  }
  state.close();
  await toolbox?.close();
}

// An escaped error never reaches Node's default handler, which prints the whole error. A
// rejection takes the same path whatever --unhandled-rejections says. The process state is then
// unknown, so it exits 1 for the supervisor to restart.
function fatal(error: unknown, origin: string): never {
  log.error({ event: 'uncaught_exception', origin, ...failure(error) });
  process.exit(1);
}
process.on('uncaughtException', fatal);
process.on('unhandledRejection', (error) => fatal(error, 'unhandledRejection'));
await main().catch((error: unknown) => {
  log.error({ event: 'command_failed', ...failure(error) });
  process.exitCode = 1;
});

// A lead run's settings: the run's own model and step limit, its own sandbox folder, and no shared notes.
function forLeadRun(loaded: Config, fireId: string): Config {
  const run = loaded.leads?.run;
  if (!run || !loaded.bash) throw new FixedError('leads_not_configured');
  const { wiki: _wiki, ...rest } = loaded;
  void _wiki;
  return { ...rest, router: { ...loaded.router, models: [run.model] },
    bash: { ...loaded.bash, workdir: join(loaded.bash.workdir, 'leads', fireId), max_steps: run.max_steps } };
}

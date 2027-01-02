import { spawn } from 'node:child_process';
import { once } from 'node:events';
import process from 'node:process';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { actCommand, keepShowing } from './act.js';
import { collect } from './approve.js';
import { connect } from './bash.js';
import { checkConfig, configJsonSchema, forJob, loadConfig, loadRole, refuseReadableWriteToken } from './config.js';
import type { Config } from './config.js';
import { FixedError, failure } from './errors.js';
import { evaluate } from './eval.js';
import { publishCommand } from './expert.js';
import { installationToken } from './github.js';
import { Health } from './health.js';
import { commands, helpText, known } from './help.js';
import { job, loadJob, watchReturns } from './job.js';
import { catalog } from './catalog.js';
import { withLeadModels } from './tools/lead-model.js';
import { withReminders } from './remind.js';
import { Proposals } from './proposal.js';
import { pickFor, router } from './router.js';
import { log, Runtime } from './runtime.js';
import { outbox, script } from './script.js';
import { isAway, jobSlack, slack, slackManifest, slackScopeCheck, webClient } from './slack.js';
import { State } from './state.js';
import { lead } from './lead.js';
import { leadList } from './lead-list.js';
import { leadRunCommand } from './lead-run.js';
import { sharedNotes, wiki } from './wiki.js';

function required(flag: string | boolean | undefined): string {
  if (typeof flag !== 'string' || !flag) throw new FixedError('missing_argument');
  return flag;
}

async function main() {
  if (['--help', '-h', 'help'].includes(process.argv[2] ?? '')) {
    process.stdout.write(helpText());
    return;
  }
  // Refused before any flag is parsed, so an unknown command reports itself whatever follows it.
  if (!known(process.argv.slice(2))) throw new FixedError('invalid_command');
  if (process.argv[2] === 'config' && process.argv[3] === 'schema') {
    parseArgs({ args: process.argv.slice(4), options: commands['config schema'].flags });
    process.stdout.write(`${JSON.stringify(configJsonSchema())}\n`);
    return;
  }
  if (process.argv[2] === 'config' && process.argv[3] === 'check') {
    const { values } = parseArgs({ args: process.argv.slice(4), options: commands['config check'].flags });
    const result = checkConfig(required(values.config));
    process.stdout.write(`${JSON.stringify({ event: 'config_checked', ...result })}\n`);
    if (!result.ok) process.exitCode = 1;
    return;
  }
  process.umask(0o077);
  if (process.argv[2] === 'slack' && process.argv[3] === 'manifest') {
    const { values } = parseArgs({ args: process.argv.slice(4), options: commands['slack manifest'].flags });
    process.stdout.write(slackManifest(loadConfig(required(values.config)), required(values.name)));
    return;
  }
  if (process.argv[2] === 'wiki' && process.argv[3] === 'publish-expert') {
    if (!publishCommand(process.argv.slice(4))) process.exitCode = 1;
    return;
  }
  if (process.argv[2] === 'wiki') {
    if (!await wiki(process.argv.slice(3))) process.exitCode = 1;
    return;
  }
  if (process.argv[2] === 'lead' && process.argv[3] === 'list') {
    if (!await leadList(process.argv.slice(4))) process.exitCode = 1;
    return;
  }
  // `agens lead run --config X --fire ID` runs a model, so it shares the setup below; the other lead commands don't.
  const leadRunCall = process.argv[2] === 'lead' && process.argv[3] === 'run';
  if (process.argv[2] === 'lead' && !leadRunCall) {
    if (!await lead(process.argv.slice(3))) process.exitCode = 1;
    return;
  }
  const [command, ...args] = leadRunCall ? ['lead-run', ...process.argv.slice(4)] : process.argv.slice(2);
  const { values } = parseArgs({ args, options: { ...commands.serve.flags,
    ...(command === 'script' ? commands.script.flags : {}),
    ...(command === 'job' ? commands.job.flags : {}),
    ...(command === 'lead-run' ? commands['lead run'].flags : {}),
    ...(command === 'eval' ? commands.eval.flags : {}),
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
  if (command === 'lead-run') {
    if (!await leadRunCommand(config, configPath, fireId!)) process.exitCode = 1;
    return;
  }
  refuseReadableWriteToken(config);
  const role = loadRole(config);
  if (command === 'eval') {
    const toolbox = await connect(config, configPath);
    try {
      await evaluate(config, role, toolbox, required(values.questions), required(values.results),
        typeof values.models === 'string' ? values.models.split(',') : undefined, values.replies === true);
    } finally {
      await toolbox?.close();
    }
    return;
  }
  const spec = command === 'job' ? loadJob(config, required(values.job), required(values['run-id']), values.returned === true) : undefined;
  const state = new State(config);
  const toolbox = await connect(config, configPath).catch((error: unknown) => { state.close(); throw error; });
  try {
    // Only `serve` reads the picker's named list; a job or a script reads the headerless list for modes alone.
    const models = catalog(config, command === 'serve');
    // The day's notes from every teammate, read for each request.
    const shared = config.wiki;
    // Only `serve` clears a saved pick the router no longer lists.
    const { pick, pickable } = pickFor(command === 'serve' && !!config.model_picker, (listed) => state.getPick(listed)?.model ?? null, models);
    let tools = toolbox;
    if (command === 'serve' && tools) {
      if (config.reminders) tools = withReminders(tools, config.reminders, state);
      if (config.leads?.run) tools = withLeadModels(tools, config, state, models);
    }
    const answer = router(config, role, pick, pickable, tools,
      shared ? () => sharedNotes(shared) : undefined, models);
    if (spec) {
      // Waiting has its own notice. Keep the timer's OnFailure for failures that need attention.
      const client = webClient(config);
      const offer = config.approvals ? async (event: Parameters<typeof collect>[3]) => {
        const proposals = new Proposals(config.state_path);
        try {
          await collect(config, proposals, client, event);
        } finally {
          proposals.close();
        }
      } : undefined;
      const result = await job(config, state, answer, jobSlack(client), spec, AbortSignal.timeout(spec.timeout_s * 1000), offer);
      if (result.status !== 'delivered' && result.status !== 'waiting') process.exitCode = 1;
    } else if (command === 'serve') {
      const checkScopes = slackScopeCheck(config, webClient(config, 10_000));
      const app = config.bash?.github_app;
      const health = config.health_path
        ? new Health(config.health_path, config, state, models, checkScopes, toolbox,
          app && installationToken(app).limit) : undefined;
      const transport = slack(config, state, models, (connected) => { if (health) health.connected = connected; });
      const runtime = new Runtime(config, state, answer, transport.send, transport.history, transport.offer, true, transport.react);
      // End each running request with a plain notice, stop the sandbox's proxy, then exit 0. Re-raising the signal
      // does nothing in a container, where this process is PID 1 and the kernel drops a signal's default action, so
      // the stop would hang until the runtime killed it and recorded a failure.
      for (const signal of ['SIGTERM', 'SIGINT'] as const) {
        process.once(signal, () => {
          void runtime.stop().finally(() => (toolbox?.close() ?? Promise.resolve())
            .finally(() => process.exit(0)));
        });
      }
      if (health) health.start(20);
      else await checkScopes();
      await transport.start(runtime);
      // Cards and lead threads are kept current by this process, with or without a scheduled `agens act`.
      if (config.approvals) keepShowing(config, webClient(config));
      // Answer what a stopped process left, then retry any notice that failed to send, every five minutes.
      await runtime.recover();
      setInterval(() => { void runtime.recover(); }, 300_000).unref();
      const followUp = () => void runtime.followUp().catch((error: unknown) => {
        log.error({ event: 'reminder_failed', ...failure(error) });
      });
      followUp();
      setInterval(followUp, 60_000).unref();
      // The run is the one-shot command that the operator's scheduler starts too, with its own claim, deadline and sandbox.
      const start = async (name: string, runId: string) => {
        const run = spawn(process.execPath, [...process.execArgv, process.argv[1]!, 'job', '--config', configPath, '--job', name, '--run-id', runId,
          '--returned'], { stdio: ['ignore', 'inherit', 'inherit'] });
        // Its own log lines name the cause of a failure.
        const [code] = await once(run, 'exit') as [number | null];
        if (code !== 0) throw new FixedError('job_failed');
      };
      const look = () => void watchReturns(config, state, isAway(webClient(config, 10_000)), start).then(() => setTimeout(look, 60_000).unref());
      look();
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
  const fields = failure(error);
  log.error({ event: 'command_failed', ...fields });
  if (fields.error === 'invalid_command') process.stderr.write(helpText());
  process.exitCode = 1;
});

// A lead run's settings: the run's step limit, and its own sandbox folder.
function forLeadRun(loaded: Config, fireId: string): Config {
  const run = loaded.leads?.run;
  if (!run || !loaded.bash) throw new FixedError('leads_not_configured');
  return { ...loaded,
    bash: { ...loaded.bash, workdir: join(run.workdir, fireId), max_steps: run.max_steps } };
}

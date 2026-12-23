import { accessSync, constants } from 'node:fs';
import process from 'node:process';
import { parseArgs } from 'node:util';
import { actCommand } from './act.js';
import { loadConfig, loadRole } from './config.js';
import { FixedError, failure } from './errors.js';
import { Health } from './health.js';
import { job, loadJob } from './job.js';
import { catalog, router } from './router.js';
import { log, Runtime } from './runtime.js';
import { outbox, script } from './script.js';
import { jobSlack, slack, webClient } from './slack.js';
import { State } from './state.js';

function readable(path: string): boolean {
  try {
    accessSync(path, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

function required(flag: string | boolean | undefined): string {
  if (typeof flag !== 'string' || !flag) throw new FixedError('missing_argument');
  return flag;
}

async function main() {
  process.umask(0o077);
  const [command, ...args] = process.argv.slice(2);
  if (command !== 'serve' && command !== 'script' && command !== 'job' && command !== 'act') throw new FixedError('invalid_command');
  const { values } = parseArgs({ args, options: { config: { type: 'string' },
    ...(command === 'script' ? {
      events: { type: 'string' }, outbox: { type: 'string' }, results: { type: 'string' },
      'deadline-seconds': { type: 'string' },
    } as const : {}),
    ...(command === 'job' ? { job: { type: 'string' }, 'run-id': { type: 'string' } } as const : {}),
  } });
  const config = loadConfig(required(values.config));
  if (command === 'act') {
    if (!await actCommand(config)) process.exitCode = 1;
    return;
  }
  // The write token belongs to `agens act` alone. A process that calls the model, and any sandbox it
  // starts as the same user, must not be able to read it, so the file must be unreadable to this uid.
  const writeToken = config.approvals?.github_token_file;
  if (writeToken && readable(writeToken)) throw new FixedError('write_token_readable');
  const role = loadRole(config);
  const spec = command === 'job' ? loadJob(config, required(values.job), required(values['run-id'])) : undefined;
  const state = new State(config);
  try {
    const models = catalog(config);
    const answer = router(config, role, () => state.getPick()?.model ?? null, () => models.pickable);
    if (spec) {
      // Exit 1 unless the post is delivered, now or by an earlier run, so the timer's OnFailure fires.
      const result = await job(config, state, answer, jobSlack(webClient(config)), spec, AbortSignal.timeout(120_000));
      if (result.status !== 'delivered') process.exitCode = 1;
      state.close();
      return;
    }
    if (command === 'serve') {
      const health = config.health_path
        ? new Health(config.health_path, config, state, models) : undefined;
      const transport = slack(config, state, models, (connected) => { if (health) health.connected = connected; });
      health?.start(20);
      await transport.start(new Runtime(config, state, answer, transport.send, transport.history, transport.offer));
      return;
    }
    // Script events are never threaded; there is no earlier thread to read.
    const runtime = new Runtime(config, state, answer, outbox(required(values.outbox)), async () => []);
    await script(runtime, config, required(values.events), required(values.results), Number(values['deadline-seconds']));
  } catch (error) {
    state.close();
    throw error;
  }
  state.close();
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

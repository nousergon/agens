import process from 'node:process';
import { parseArgs } from 'node:util';
import { connect } from './bash.js';
import { loadConfig, loadRole } from './config.js';
import { FixedError, failure } from './errors.js';
import { evaluate } from './eval.js';
import { Health } from './health.js';
import { catalog, router } from './router.js';
import { log, Runtime } from './runtime.js';
import { outbox, script } from './script.js';
import { slack } from './slack.js';
import { State } from './state.js';

function required(flag: string | boolean | undefined): string {
  if (typeof flag !== 'string' || !flag) throw new FixedError('missing_argument');
  return flag;
}

async function main() {
  process.umask(0o077);
  const [command, ...args] = process.argv.slice(2);
  if (command !== 'serve' && command !== 'script' && command !== 'eval') throw new FixedError('invalid_command');
  const { values } = parseArgs({ args, options: { config: { type: 'string' },
    ...(command === 'script' ? {
      events: { type: 'string' }, outbox: { type: 'string' }, results: { type: 'string' },
      'deadline-seconds': { type: 'string' },
    } as const : {}),
    ...(command === 'eval' ? { questions: { type: 'string' }, results: { type: 'string' }, models: { type: 'string' } } as const : {}),
  } });
  const config = loadConfig(required(values.config));
  const role = loadRole(config);
  if (command === 'eval') {
    const toolbox = await connect(config);
    try {
      await evaluate(config, role, toolbox, required(values.questions), required(values.results),
        typeof values.models === 'string' ? values.models.split(',') : undefined);
    } finally {
      await toolbox?.close();
    }
    return;
  }
  const state = new State(config);
  const toolbox = await connect(config).catch((error: unknown) => { state.close(); throw error; });
  try {
    const models = catalog(config);
    const answer = router(config, role, () => state.getPick()?.model ?? null, () => models.pickable, toolbox);
    if (command === 'serve') {
      const health = config.health_path
        ? new Health(config.health_path, config, state, models) : undefined;
      const transport = slack(config, state, models, (connected) => { if (health) health.connected = connected; });
      health?.start(20);
      // Stop the sandbox's proxy, then let the signal take its default course.
      if (toolbox) for (const signal of ['SIGTERM', 'SIGINT'] as const) {
        process.once(signal, () => { void toolbox.close().finally(() => process.kill(process.pid, signal)); });
      }
      await transport.start(new Runtime(config, state, answer, transport.send, transport.history));
      return;
    }
    // Script events are never threaded; there is no earlier thread to read.
    const runtime = new Runtime(config, state, answer, outbox(required(values.outbox)), async () => []);
    await script(runtime, config, required(values.events), required(values.results), Number(values['deadline-seconds']));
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

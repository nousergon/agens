import process from 'node:process';
import { parseArgs } from 'node:util';
import { loadConfig, loadRole } from './config.js';
import { FixedError, failure } from './errors.js';
import { Health } from './health.js';
import { probe, router } from './router.js';
import { log, Runtime } from './runtime.js';
import { outbox, script } from './script.js';
import { State } from './state.js';

function required(flag: string | boolean | undefined): string {
  if (typeof flag !== 'string' || !flag) throw new FixedError('missing_argument');
  return flag;
}

async function main() {
  process.umask(0o077);
  const [command, ...args] = process.argv.slice(2);
  if (command !== 'serve' && command !== 'script') throw new FixedError('invalid_command');
  const { values } = parseArgs({ args, options: { config: { type: 'string' },
    ...(command === 'script' ? {
      events: { type: 'string' }, outbox: { type: 'string' }, results: { type: 'string' },
      'deadline-seconds': { type: 'string' },
    } as const : {}),
  } });
  const config = loadConfig(required(values.config));
  const answer = router(config.router, loadRole(config));
  if (command === 'serve') {
    const { slack } = await import('./slack.js');
    const state = new State(config);
    const health = config.health_path ? new Health(config.health_path, state, probe(config.router)) : undefined;
    const transport = slack(config, (connected) => { if (health) health.connected = connected; });
    try {
      health?.start(20);
      await transport.start(new Runtime(config, state, answer, transport.send));
    } catch (error) {
      state.close();
      throw error;
    }
    return;
  }

  const state = new State(config);
  try {
    const runtime = new Runtime(config, state, answer, outbox(required(values.outbox)));
    await script(runtime, config, required(values.events), required(values.results), Number(values['deadline-seconds']));
  } finally {
    state.close();
  }
}

function report(event: string, error: unknown): void {
  log.error({ event, ...failure(error) });
  process.exitCode = 1;
}

// Nothing reaches the default handler, which prints the whole error. After an escaped error the
// process state is unknown, so it exits for the supervisor to restart.
process.on('unhandledRejection', (error) => { report('unhandled_rejection', error); process.exit(); });
process.on('uncaughtException', (error) => { report('uncaught_exception', error); process.exit(); });
await main().catch((error: unknown) => { report('command_failed', error); });

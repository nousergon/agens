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

// An escaped error, including an unhandled rejection (Node's default mode raises it here), never
// reaches Node's default handler, which prints the whole error. The process state is then
// unknown, so it exits 1 for the supervisor to restart.
process.on('uncaughtException', (error, origin) => {
  log.error({ event: 'uncaught_exception', origin, ...failure(error) });
  process.exit(1);
});
await main().catch((error: unknown) => {
  log.error({ event: 'command_failed', ...failure(error) });
  process.exitCode = 1;
});

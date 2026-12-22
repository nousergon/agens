import process from 'node:process';
import { parseArgs } from 'node:util';
import { loadConfig, loadRole } from './config.js';
import { Health } from './health.js';
import { probe, router } from './router.js';
import { log, Runtime } from './runtime.js';
import { outbox, script } from './script.js';
import { State } from './state.js';

function required(flag: string | boolean | undefined): string {
  if (typeof flag !== 'string' || !flag) throw new Error('missing_argument');
  return flag;
}

async function main() {
  process.umask(0o077);
  const [command, ...args] = process.argv.slice(2);
  if (command !== 'serve' && command !== 'script') throw new Error('invalid_command');
  const { values } = parseArgs({ args, options: { config: { type: 'string' },
    ...(command === 'script' ? {
      events: { type: 'string' }, outbox: { type: 'string' }, results: { type: 'string' },
      'deadline-seconds': { type: 'string' },
    } as const : {}),
  } });
  const config = loadConfig(required(values.config));
  const role = loadRole(config);
  const state = new State(config);
  try {
    const answer = router(config, role, () => state.getPick()?.model ?? null);
    if (command === 'serve') {
      const { slack } = await import('./slack.js');
      const health = config.health_path ? new Health(config.health_path, config, state, probe(config.router)) : undefined;
      const transport = slack(config, state, (connected) => { if (health) health.connected = connected; });
      health?.start(20);
      await transport.start(new Runtime(config, state, answer, transport.send));
      return;
    }
    const runtime = new Runtime(config, state, answer, outbox(required(values.outbox)));
    await script(runtime, config, required(values.events), required(values.results), Number(values['deadline-seconds']));
  } catch (error) {
    state.close();
    throw error;
  }
  state.close();
}

const safeErrors = new Set(['invalid_command', 'missing_argument', 'invalid_config', 'invalid_slack_config',
  'role_pin_mismatch', 'missing_credential', 'state_identity_mismatch', 'invalid_deadline', 'script_requires_channel']);

await main().catch((error: unknown) => {
  const code = error instanceof Error && safeErrors.has(error.message) ? error.message : 'unexpected_error';
  log.error({ event: 'command_failed', error: code });
  process.exitCode = 1;
});

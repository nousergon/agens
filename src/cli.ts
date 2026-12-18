import process from 'node:process';
import { parseArgs } from 'node:util';
import { loadConfig, loadRole } from './config.js';
import { clearClaim, filer } from './filing.js';
import { router } from './router.js';
import { log } from './log.js';
import { Runtime } from './runtime.js';
import { outbox, script } from './script.js';
import { State } from './state.js';

function required(flag: string | boolean | undefined): string {
  if (typeof flag !== 'string' || !flag) throw new Error('missing_argument');
  return flag;
}

async function main() {
  process.umask(0o077);
  const [command, ...args] = process.argv.slice(2);
  if (command === 'filing') {
    const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { config: { type: 'string' } } });
    const [action, repo, ...title] = positionals;
    if (action !== 'clear' || !repo || !title.length) throw new Error('invalid_command');
    const state = new State(loadConfig(required(values.config)));
    try {
      if (!clearClaim(state, repo, title.join(' '))) throw new Error('no_filing_claim');
    } finally {
      state.close();
    }
    return;
  }
  if (command !== 'serve' && command !== 'script') throw new Error('invalid_command');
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
    const transport = slack(config);
    const state = new State(config);
    try {
      await transport.start(new Runtime(config, state, answer, transport.send, filer(config, state)));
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

const safeErrors = new Set(['invalid_command', 'missing_argument', 'invalid_config', 'invalid_slack_config',
  'role_pin_mismatch', 'missing_credential', 'state_identity_mismatch', 'invalid_deadline', 'script_requires_channel',
  'no_filing_claim']);

await main().catch((error: unknown) => {
  const code = error instanceof Error && safeErrors.has(error.message) ? error.message : 'unexpected_error';
  log.error({ event: 'command_failed', error: code });
  process.exitCode = 1;
});

import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';

// Run the CLI from source in its own process, sending every HTTPS request to the local endpoint.
const hooks = `
import http from 'node:http';
import https from 'node:https';
import { registerHooks } from 'node:module';
registerHooks({ resolve: (specifier, context, next) => next(context.parentURL?.endsWith('.ts') &&
  specifier.startsWith('.') ? specifier.replace(/\\.js$/, '.ts') : specifier, context) });
https.request = (options, callback) => http.request({ ...options, protocol: 'http:', host: '127.0.0.1',
  hostname: '127.0.0.1', port: Number(process.env.EXAMPLE_SLACK_PORT), agent: false }, callback);
`;

// Never called: it shows Vitest that a test using this file depends on all that the CLI imports. Without it, Stryker leaves
// that test out when it changes a module which the test reaches only through the child process.
void (() => import('../src/cli.js'));

export async function cli(dir: string, port: number, args: string[], env: Record<string, string>) {
  writeFileSync(join(dir, 'hooks.mjs'), hooks);
  const stryker = (globalThis as { __stryker__?: { activeMutant?: string } }).__stryker__;
  const child = spawn(process.execPath, ['--experimental-transform-types', '--no-warnings', '--import',
    join(dir, 'hooks.mjs'), 'src/cli.ts', ...args], {
    timeout: 20_000, killSignal: 'SIGKILL',
    env: { PATH: process.env.PATH, ...env, EXAMPLE_SLACK_PORT: String(port),
      // Mutation testing reaches the child through the variable its instrumented code reads.
      ...(stryker?.activeMutant === undefined ? {} : { __STRYKER_ACTIVE_MUTANT__: stryker.activeMutant }) },
  });
  let output = '';
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { output += chunk; stdout += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; stderr += chunk; });
  try {
    const code = await new Promise<number | null>((resolve) => child.on('close', resolve));
    return { code, output, stdout, stderr };
  } finally {
    child.kill('SIGKILL');
  }
}

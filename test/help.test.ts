import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { commands, helpText } from '../src/help.js';
import { cli } from './child.js';

let folder: string;
beforeEach(() => { folder = mkdtempSync(join(tmpdir(), 'agens-help-')); });
afterEach(() => { rmSync(folder, { recursive: true, force: true }); });

// `wiki publish-reports` was handled by wiki.ts but missing from the table, so every hourly publish exited
// invalid_command before reading its config. A command the table lists reaches its handler, and every argument
// the table does not know prints help on stderr.
it('help_lists_every_command_on_stdout_prints_help_for_an_unknown_command_on_stderr_and_every_listed_command_reaches_its_handler', async () => {
  const names = ['serve', 'slack manifest', 'script', 'job', 'job list', 'eval', 'act', 'wiki check', 'wiki note', 'wiki sync', 'wiki consolidate',
    'wiki publish-reports', 'wiki publish-expert', 'lead fire', 'lead check', 'lead settle', 'lead run', 'lead list', 'config check', 'config schema'];
  expect(helpText().trimEnd().split('\n').map((line) => line.split(/ --| {2}/)[0])).toEqual(names);
  expect(helpText()).toContain('wiki check --dir <dir>  ');
  expect(helpText()).toContain('[--models <models>] [--replies]  ');
  for (const first of ['--help', '-h', 'help']) {
    // The named config does not exist, so reading it would fail.
    const run = await cli(folder, 0, [first, '--config', join(folder, 'missing.json')], {});
    expect(run).toMatchObject({ code: 0, stdout: helpText(), stderr: '' });
  }

  for (const args of [[], ['other'], ['other', '--bogus'], ['wiki'], ['wiki', 'other'], ['lead'], ['lead', 'other', '--bogus']]) {
    const run = await cli(folder, 0, args, {});
    expect(run).toMatchObject({ code: 1, stderr: helpText() });
    expect(run.stdout).toContain('"error":"invalid_command"');
  }

  const missing = join(folder, 'missing.json');
  const publishReports = await cli(folder, 0, ['wiki', 'publish-reports', '--config', missing, '--run-id', 'run-1'], {});
  expect(publishReports.code).toBe(1);
  expect(publishReports.stdout).not.toContain('invalid_command');
  expect(publishReports.stderr).toBe('');

  const empty = join(folder, 'empty');
  mkdirSync(empty);
  for (const name of Object.keys(commands) as (keyof typeof commands)[]) {
    const command = commands[name];
    const optional: readonly string[] = 'optional' in command ? command.optional : [];
    const args = name.split(' ');
    for (const flag of Object.keys(command.flags)) {
      if (optional.includes(flag)) continue;
      args.push(`--${flag}`, name === 'wiki check' && flag === 'dir' ? empty : missing);
    }
    const run = await cli(folder, 0, args, {});
    expect(run.output, name).not.toContain('invalid_command');
  }
}, 180_000);

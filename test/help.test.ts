import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { commands, helpText } from '../src/help.js';
import { cli } from './child.js';

let folder: string;
beforeEach(() => { folder = mkdtempSync(join(tmpdir(), 'agens-help-')); });
afterEach(() => { rmSync(folder, { recursive: true, force: true }); });

it('help_lists_every_command_on_stdout', async () => {
  const names = ['serve', 'script', 'job', 'eval', 'act', 'wiki check', 'wiki note', 'wiki consolidate',
    'wiki publish-reports', 'wiki publish-expert', 'lead fire', 'lead check', 'lead settle', 'lead run', 'lead list'];
  expect(helpText().trimEnd().split('\n').map((line) => line.split(' --')[0])).toEqual(names);
  expect(helpText()).toContain('wiki check --dir <dir>  ');
  for (const first of ['--help', '-h', 'help']) {
    // The named config does not exist, so reading it would fail.
    const run = await cli(folder, 0, [first, '--config', join(folder, 'missing.json')], {});
    expect(run).toMatchObject({ code: 0, stdout: helpText(), stderr: '' });
  }
}, 60_000);

it('no_command_or_an_unknown_one_prints_help_on_stderr', async () => {
  for (const args of [[], ['other'], ['other', '--bogus'], ['wiki'], ['wiki', 'other'], ['lead'], ['lead', 'other', '--bogus']]) {
    const run = await cli(folder, 0, args, {});
    expect(run).toMatchObject({ code: 1, stderr: helpText() });
    expect(run.stdout).toContain('"error":"invalid_command"');
  }
}, 60_000);

// `wiki publish-reports` was handled by wiki.ts but missing from the table, so every hourly publish exited
// invalid_command before reading its config. A command the table lists reaches its handler.
it('wiki_publish_reports_is_a_known_command_and_reaches_its_config', async () => {
  const run = await cli(folder, 0, ['wiki', 'publish-reports', '--config', join(folder, 'missing.json'),
    '--run-id', 'run-1'], {});
  expect(run.code).toBe(1);
  expect(run.stdout).not.toContain('invalid_command');
  expect(run.stderr).toBe('');
}, 60_000);

// A command listed in the table must reach its handler through main, not stop at invalid_command before loading config.
it('every_listed_command_reaches_its_handler', async () => {
  const missing = join(folder, 'missing.json');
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
}, 60_000);

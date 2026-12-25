import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { COMMAND_NAMES, helpText } from '../src/help.js';
import { cli } from './child.js';

// One line per command, each naming --flag, and no deployment fact (a host or a price) in the text.
it('--help names every command, its flags and what it does on one line each', () => {
  const lines = helpText().trimEnd().split('\n');
  expect(lines.map((line) => line.split(' ')[0])).toHaveLength(COMMAND_NAMES.length);
  for (const name of ['serve', 'script', 'job', 'eval', 'act', 'wiki note', 'wiki consolidate',
    'lead fire', 'lead check', 'lead settle']) {
    const line = lines.find((candidate) => candidate.startsWith(`${name} `));
    expect(line).toMatch(/ --[a-z]/);
    expect(line!.slice(name.length)).toMatch(/ {2}\S/);
  }
  expect(helpText()).not.toMatch(/https?:|www\.|\$\d|per (hour|month|day)\b/i);
});

it('--help and -h print that text to stdout and exit 0', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agens-help-'));
  try {
    for (const flag of ['--help', '-h']) {
      // No config is supplied, so a read of one would fail the run.
      const run = await cli(dir, 1, [flag], {});
      expect([run.code, run.output]).toEqual([0, helpText()]);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

it('no command or an unknown one logs invalid_command and says so on stderr', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agens-help-'));
  try {
    for (const args of [[], ['other', '--config', 'none.json']]) {
      const run = await cli(dir, 1, args, {});
      expect(run.code).toBe(1);
      expect(run.output).toMatch(/"error":"invalid_command"/);
      expect(run.output).toMatch(/^invalid_command$/m);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);

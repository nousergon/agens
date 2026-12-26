import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Config } from '../src/config.js';
import { publishReports, reportTool, saveReport } from '../src/report.js';

const identity = { GIT_AUTHOR_NAME: 'seed', GIT_AUTHOR_EMAIL: 'seed@example.invalid', GIT_COMMITTER_NAME: 'seed',
  GIT_COMMITTER_EMAIL: 'seed@example.invalid' };
let folder: string;
let repo: string;
let outbox: string;
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...identity } }).trim();
const reports = () => ({ rules_path: join(folder, 'rules.md'), rules_sha256: createHash('sha256').update('Rules.\n').digest('hex'),
  outbox_path: outbox, link_base: 'https://wiki.example/reports', max_words: 100 });
const scan = () => join(folder, 'gitleaks.toml');

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'agens-report-'));
  repo = join(folder, 'wiki');
  outbox = join(folder, 'outbox');
  writeFileSync(join(folder, 'rules.md'), 'Rules.\n');
  git(folder, 'init', '-q', '--bare', '-b', 'main', join(folder, 'wiki.git'));
  git(folder, 'clone', '-q', join(folder, 'wiki.git'), 'wiki');
  writeFileSync(join(repo, 'index.md'), 'seed\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'Seed');
  git(repo, 'push', '-q', 'origin', 'HEAD:main');
  git(repo, 'branch', '-q', '--set-upstream-to', 'origin/main');
  // A stand-in for gitleaks: a finding when the text contains LEAK.
  mkdirSync(join(folder, 'bin'));
  writeFileSync(join(folder, 'bin', 'gitleaks'), '#!/bin/sh\ncode=1; prev=\nfor a; do [ "$prev" = --exit-code ] && code=$a; prev=$a; done\n'
    + 'text=$(cat)\ncase "$text" in *LEAK*) exit "$code";; esac\nexit 0\n');
  chmodSync(join(folder, 'bin', 'gitleaks'), 0o755);
  vi.stubEnv('PATH', `${join(folder, 'bin')}:${process.env.PATH ?? ''}`);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(folder, { recursive: true });
});

it('the rules reach the model only when it starts a report, and a changed rules file is refused', async () => {
  const config = { reports: reports(), wiki: { author: 'neo', secret_scan_config: scan(), repo_path: repo } } as unknown as Config;
  const { report } = reportTool(config, () => [], () => new Date('2026-12-26T12:00:00Z'));
  const call = (input: { title?: string; body?: string }) => report!.execute!(input, { toolCallId: 'x', messages: [], context: {} });
  expect(await call({})).toEqual({ rules: 'Rules.\n', max_words: 100 });
  expect(await call({ title: 'Console review', body: 'Short.' }))
    .toMatchObject({ link: 'https://wiki.example/reports/neo/2026-12-26-console-review.md' });
  writeFileSync(join(folder, 'rules.md'), 'Edited.\n');
  expect(await call({})).toEqual({ error: 'prompt_pin_mismatch' });
});

it('a report past the word limit needs a stated reason, and a held secret or a scan finding is never saved', () => {
  const long = 'word '.repeat(101);
  const save = (body: string, held: string[] = []) => saveReport(reports(), scan(), 'neo', held, { title: 'T', body }, '2026-12-26', repo);
  expect(() => save(long)).toThrow('report_too_long');
  expect(save(`Longer because: ten pages were asked for.\n\n${long}`)).toBe('2026-12-26-t');
  expect(() => save('token held-value here', ['held-value'])).toThrow('wiki_secret_found');
  expect(() => save('a LEAK here')).toThrow('wiki_secret_found');
  expect(readdirSync(outbox)).toEqual(['2026-12-26-t.md']);
});

it('publishing commits only reports/<author>/ as <author>-reports, then empties the outbox; a stray commit stops it', () => {
  saveReport(reports(), scan(), 'neo', [], { title: 'Console review', body: 'Short.' }, '2026-12-26', repo);
  const run = () => publishReports({ repo, author: 'neo', outbox, scan: scan(), runId: 'run-1' });
  expect(run()).toBe(1);
  // A run that stopped after its push left the copy in the outbox: the next run only removes it.
  writeFileSync(join(outbox, '2026-12-26-console-review.md'), readFileSync(join(repo, 'reports/neo/2026-12-26-console-review.md')));
  expect(run()).toBe(1);
  expect(readdirSync(outbox)).toEqual([]);
  expect(readdirSync(outbox)).toEqual([]);
  const check = join(folder, 'check');
  git(folder, 'clone', '-q', join(folder, 'wiki.git'), check);
  expect(readFileSync(join(check, 'reports/neo/2026-12-26-console-review.md'), 'utf8')).toContain('# Console review');
  expect(git(check, 'log', '-1', '--format=%an', '--name-only')).toBe('neo-reports\n\nreports/neo/2026-12-26-console-review.md');
  expect(run()).toBe(0);
  // The same title the same day after a publish gets a new name, so the first link keeps serving the first report.
  expect(saveReport(reports(), scan(), 'neo', [], { title: 'Console review', body: 'Again.' }, '2026-12-26', repo))
    .toBe('2026-12-26-console-review-2');
  expect(run()).toBe(1);

  git(check, 'pull', '-q');
  writeFileSync(join(check, 'index.md'), 'changed\n');
  git(check, 'commit', '-q', '-am', 'Stray', '--author', 'neo-reports <x@example.invalid>');
  git(check, 'push', '-q', 'origin', 'HEAD:main');
  saveReport(reports(), scan(), 'neo', [], { title: 'Next', body: 'Short.' }, '2026-12-27', repo);
  expect(run).toThrow('report_path_refused');
  expect(existsSync(join(outbox, '2026-12-27-next.md'))).toBe(true);
});

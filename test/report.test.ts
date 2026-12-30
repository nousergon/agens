import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Config } from '../src/config.js';
import { publishReports, reportTool, saveReport } from '../src/report.js';
import { git, wikiRepo } from './wiki-repo.js';

let folder: string;
let repo: string;
let outbox: string;
const reports = () => ({ rules_path: join(folder, 'rules.md'), rules_sha256: createHash('sha256').update('Rules.\n').digest('hex'),
  outbox_path: outbox, link_base: 'https://wiki.example/reports', max_words: 100, publish_wait_s: 0 });
const scan = () => join(folder, 'gitleaks.toml');

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'agens-report-'));
  repo = wikiRepo(folder, join(folder, 'wiki.git'));
  outbox = join(folder, 'outbox');
  writeFileSync(join(folder, 'rules.md'), 'Rules.\n');
  vi.stubEnv('PATH', `${join(folder, 'bin')}:${process.env.PATH ?? ''}`);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(folder, { recursive: true });
});

it('the rules reach the model only when it starts a report, and a changed rules file is refused', async () => {
  const config = { reports: reports(), wiki: { author: 'neo', secret_scan_config: scan(), repo_path: repo } } as unknown as Config;
  const { report } = reportTool(config, () => [], () => new Date('2026-12-26T12:00:00Z'));
  const call = (input: { title?: string; body?: string }) => report!.execute!(input, { toolCallId: 'x', messages: [], context: {} });
  expect(await call({})).toEqual({ rules: 'Rules.\n', max_words: 100 });
  expect((await call({ title: 'Console review', body: 'Short.' })).link)
    .toMatch(/^https:\/\/wiki\.example\/reports\/neo\/2026-12-26-console-review-[0-9a-f]{8}\.md$/);
  writeFileSync(join(folder, 'rules.md'), 'Edited.\n');
  expect(await call({})).toEqual({ error: 'prompt_pin_mismatch' });
});

it('link_before_the_report_is_there: only a file removed by the deadline gets the published note', async () => {
  vi.useFakeTimers();
  const config = { reports: { ...reports(), publish_wait_s: 8 },
    wiki: { author: 'neo', secret_scan_config: scan() } } as unknown as Config;
  const { report } = reportTool(config, () => []);
  const save = () => report!.execute!({ title: 'Review', body: 'Short.' }, { toolCallId: 'x', messages: [], context: {} });
  const start = Date.now();
  setTimeout(() => unlinkSync(join(outbox, readdirSync(outbox)[0]!)), 5000);
  const published = Promise.resolve(save()).then((result) => ({ result, elapsed: Date.now() - start }));
  await vi.runAllTimersAsync();
  expect((await published).elapsed).toBe(5000);
  expect((await published).result).toMatchObject({ link: expect.stringContaining('/neo/'),
    note: 'It is published. Reply with a short summary and this link.' });
  const waiting = save();
  await vi.runAllTimersAsync();
  expect(Date.now() - start).toBe(13000);
  expect(await waiting).toMatchObject({ link: expect.stringContaining('/neo/'),
    note: 'It opens within the hour. Say so beside the link.' });
  const missing = save();
  rmSync(outbox, { recursive: true });
  await vi.runAllTimersAsync();
  expect(await missing).toEqual({ error: 'unexpected_error' });
});

it('a report past the word limit needs a stated reason, a held secret or a scan finding is never saved, and no two share a name', () => {
  const long = 'word '.repeat(101);
  const save = (body: string, held: string[] = []) => saveReport(reports(), scan(), 'neo', held, { title: 'T', body }, '2026-12-26');
  expect(() => save(long)).toThrow('report_too_long');
  const first = save(`Longer because: ten pages were asked for.\n\n${long}`);
  expect(first).toMatch(/^2026-12-26-t-[0-9a-f]{8}$/);
  expect(() => save('token held-value here', ['held-value'])).toThrow('wiki_secret_found');
  expect(() => save('a LEAK here')).toThrow('wiki_secret_found');
  const second = save('Same title, same day.');
  expect(second).not.toBe(first);
  expect(readdirSync(outbox).sort()).toEqual([`${first}.md`, `${second}.md`].sort());
});

it('publishing commits only reports/<author>/ as <author>-reports, then empties the outbox; a stray commit stops it', () => {
  const name = saveReport(reports(), scan(), 'neo', [], { title: 'Console review', body: 'Short.' }, '2026-12-26');
  const path = `reports/neo/${name}.md`;
  const run = () => publishReports({ repo, author: 'neo', outbox, scan: scan(), runId: 'run-1' });
  expect(run()).toBe(1);
  expect(readdirSync(outbox)).toEqual([]);
  const check = join(folder, 'check');
  git(folder, 'clone', '-q', join(folder, 'wiki.git'), check);
  expect(readFileSync(join(check, path), 'utf8')).toContain('# Console review');
  expect(git(check, 'log', '-1', '--format=%an', '--name-only')).toBe(`neo-reports\n\n${path}`);
  expect(run()).toBe(0);
  // A run that stopped after its push left the copy in the outbox: the next run only removes it, and a different
  // file under a published name is refused, so a link keeps serving what it first served.
  writeFileSync(join(outbox, `${name}.md`), readFileSync(join(repo, path)));
  expect(run()).toBe(1);
  expect(readdirSync(outbox)).toEqual([]);
  writeFileSync(join(outbox, `${name}.md`), 'Something else.\n');
  expect(run).toThrow('report_path_refused');
  unlinkSync(join(outbox, `${name}.md`));

  writeFileSync(join(check, 'index.md'), 'changed\n');
  git(check, 'commit', '-q', '-am', 'Stray', '--author', 'neo-reports <x@example.invalid>');
  git(check, 'push', '-q', 'origin', 'HEAD:main');
  const next = saveReport(reports(), scan(), 'neo', [], { title: 'Next', body: 'Short.' }, '2026-12-27');
  expect(run).toThrow('report_path_refused');
  expect(existsSync(join(outbox, `${next}.md`))).toBe(true);
});

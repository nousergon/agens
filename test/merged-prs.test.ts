import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';

const TOOL = join(import.meta.dirname, '..', 'tools', 'merged-prs');

// A stub curl that records each URL it is asked for and answers from a fixed list of pages.
function run(pages: object[], ...args: string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'merged-prs-'));
  pages.forEach((page, i) => writeFileSync(join(dir, `page${i + 1}.json`), JSON.stringify(page)));
  writeFileSync(join(dir, 'curl'), `#!/usr/bin/env bash
url="\${@: -1}"; echo "$url" >> "${dir}/urls"; cat "${dir}/page\${url##*page=}.json"
`);
  chmodSync(join(dir, 'curl'), 0o755);
  const result = spawnSync(TOOL, args, { encoding: 'utf8', env: { PATH: `${dir}:${process.env.PATH}` } });
  return { ...result, urls: readFileSync(join(dir, 'urls'), 'utf8').trim().split('\n') };
}

const item = (repo: string) => ({ repository_url: `https://api.github.com/repos/example/${repo}` });

it('counts one fixed overnight window in local time, across every page, with its query', () => {
  const full = Array.from({ length: 100 }, (_, i) => item(i < 60 ? 'api' : 'web'));
  const { stdout, status, urls } = run([{ total_count: 101, incomplete_results: false, items: full },
    { total_count: 101, incomplete_results: false, items: [item('docs')] }],
  '--org', 'example', '--tz', 'America/Los_Angeles', '--end', '2026-12-25');
  expect(status).toBe(0);
  expect(urls).toHaveLength(2);
  expect(urls[0]).toContain('merged%3A2026-12-25T03%3A00%3A00Z..2026-12-25T15%3A00%3A00Z');
  expect(stdout.split('\n').slice(0, 4)).toEqual([
    'window: 2026-12-24 19:00 to 2026-12-25 07:00 America/Los_Angeles (2026-12-25T03:00:00Z to 2026-12-25T15:00:00Z)',
    'merged: 101', 'complete: yes', 'by repository: api 60, web 40, docs 1']);
});

it('says the count may be short when the search is incomplete', () => {
  const { stdout } = run([{ total_count: 3, incomplete_results: true, items: [item('api')] }],
    '--org', 'example', '--end', '2026-12-25');
  expect(stdout).toContain('complete: no, the count may be short');
});

it('refuses a zone that is a folder, an hour past 23 and a missing org, before any request', () => {
  for (const args of [['--org', 'example', '--tz', 'America'], ['--org', 'example', '--to', '24:00'], []]) {
    const result = spawnSync(TOOL, args, { encoding: 'utf8' });
    expect(result.status).toBe(2);
  }
});

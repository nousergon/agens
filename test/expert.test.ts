import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { outline, publishExpert } from '../src/expert.js';
import { lock } from '../src/wiki.js';

const identity = { GIT_AUTHOR_NAME: 'seed', GIT_AUTHOR_EMAIL: 'seed@example.invalid', GIT_COMMITTER_NAME: 'seed',
  GIT_COMMITTER_EMAIL: 'seed@example.invalid' };
let folder: string;
let repo: string;
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...identity } }).trim();
const bare = () => join(folder, 'agens-wiki.git');

const good = (checked = '2026-12-29', view = 'Dashboards should show the few numbers that move a decision.') => [
  '# Data science, dashboards and metrics',
  `Last checked: ${checked}`,
  '',
  '## My view',
  view,
  '',
  '## What changed recently',
  '- A survey of metric design was published (https://example.org/paper, 2026-12-20).',
  '',
  '## Analysis',
  '### Fewer metrics',
  'Most pages carry too many charts.',
  '',
  '## Future opportunities',
  '- **watching**: one health number per product. Evidence: three pages repeat it.',
  '',
  '## Must reads',
  '- [How to measure anything](https://example.org/book): a classic on measuring the hard things.',
  '',
  '## Sources',
  '- https://example.org/paper, read 2026-12-28',
  '',
].join('\n');

function paths(file: string, runId = 'run-1') {
  return { repo, agent: 'neo', file, scan: join(folder, 'gitleaks.toml'), out: join(folder, 'out'), runId };
}
function write(text: string) {
  const file = join(folder, 'page.md');
  writeFileSync(file, text);
  return file;
}

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'agens-expert-'));
  repo = join(folder, 'wiki');
  git(folder, 'init', '-q', '--bare', '-b', 'main', bare());
  git(folder, 'clone', '-q', bare(), 'wiki');
  writeFileSync(join(repo, 'index.md'), 'seed\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'Seed');
  git(repo, 'push', '-q', 'origin', 'HEAD:main');
  git(repo, 'branch', '-q', '--set-upstream-to', 'origin/main');
  // A stand-in for gitleaks: a finding when the text contains LEAK, a failure to run when it contains BROKEN.
  mkdirSync(join(folder, 'bin'));
  writeFileSync(join(folder, 'bin', 'gitleaks'), '#!/bin/sh\ncode=1; prev=\nfor a; do [ "$prev" = --exit-code ] && code=$a; prev=$a; done\n'
    + 'text=$(cat)\ncase "$text" in *BROKEN*) exit 1;; *LEAK*) exit "$code";; esac\nexit 0\n');
  chmodSync(join(folder, 'bin', 'gitleaks'), 0o755);
  vi.stubEnv('PATH', `${join(folder, 'bin')}:${process.env.PATH ?? ''}`);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(folder, { recursive: true });
});

it('a page in the outline passes, and each broken rule fails with its own code, never page text', () => {
  expect(outline(good())).toEqual([]);
  expect(outline(good().replace('## Analysis', '## Thoughts'))).toContain('unknown_section');
  expect(outline(good().replace('## Must reads', '## Must').replace('## Analysis', '## Must reads').replace('## Must\n', '## Analysis\n')))
    .toContain('section_order');
  expect(outline(good().replace(/## Sources[^]*$/, ''))).toContain('missing_section');
  expect(outline(good().replace('Last checked: 2026-12-29', 'Checked recently'))).toContain('no_last_checked');
  expect(outline(`${good()}| a | b |\n`)).toContain('table');
  expect(outline(good().replace('Most pages', '<script>x</script> Most pages'))).toContain('html');
  expect(outline(good().replace('https://example.org/book', 'http://example.org/book'))).toContain('link_not_https');
  expect(outline(good().replace('(https://example.org/paper, 2026-12-20)', '(last week)'))).toContain('change_without_source');
  const reads = Array.from({ length: 11 }, (_, i) => `- [Read ${i}](https://example.org/${i}): why.`).join('\n');
  expect(outline(good().replace(/## Must reads\n[^\n]+/, `## Must reads\n${reads}`))).toContain('too_many_reads');
  expect(outline(good().replace('## My view', '## Ready to try\n- one health number per product\n\n## My view'))).toEqual([]);
  // A fence would hide structure from these rules; ordered and "+" items count like "-" items.
  expect(outline(`${good()}\`\`\`\n## Thoughts\n\`\`\`\n`)).toContain('code');
  const ordered = Array.from({ length: 11 }, (_, i) => `${i + 1}. [Read ${i}](https://example.org/${i}): why.`).join('\n');
  expect(outline(good().replace(/## Must reads\n[^\n]+/, `## Must reads\n${ordered}`))).toContain('too_many_reads');
  expect(outline(good().replace('https://example.org/book', 'HTTPS://example.org/book'))).toEqual([]);
});

it('a page over the size limit fails, and one exactly at the limit passes', () => {
  const limit = 65_536;
  const base = good();
  const exact = base + 'a'.repeat(limit - Buffer.byteLength(base));
  expect(Buffer.byteLength(exact)).toBe(limit);
  expect(outline(exact)).not.toContain('too_large');
  expect(outline(`${exact}a`)).toContain('too_large');
});

it('a page whose first line is not a top-level title fails', () => {
  expect(outline(good().replace(/^# [^\n]+/, 'Data science'))).toContain('no_title');
  expect(outline(good().replace(/^# /, '## '))).toContain('no_title');
});

it('a page missing any required section fails', () => {
  const required = ['My view', 'What changed recently', 'Analysis', 'Future opportunities', 'Must reads', 'Sources'];
  for (const title of required) {
    const lines = good().split('\n');
    const start = lines.indexOf(`## ${title}`);
    expect(start).toBeGreaterThan(-1);
    let end = start + 1;
    while (end < lines.length && !lines[end]!.startsWith('## ')) end += 1;
    lines.splice(start, end - start);
    expect(outline(lines.join('\n'))).toContain('missing_section');
  }
});

it('curation commits only the agent\'s page, measures how much changed, and writes what the console reads', () => {
  const first = publishExpert(paths(write(good())));
  expect(first.commit).toMatch(/^[0-9a-f]{40}$/);
  expect(git(bare(), 'show', 'main:experts/neo/index.md') + '\n').toBe(good());
  expect(git(bare(), 'log', '-1', '--format=%an %s', 'main')).toBe('neo-expert Curate experts/neo/index.md');
  // A quiet week changes only the date: still a good run, with a small share of lines changed.
  const quiet = publishExpert(paths(write(good('2027-01-05')), 'run-2'));
  expect(quiet.commit).toMatch(/^[0-9a-f]{40}$/);
  expect(quiet.changed_share).toBeGreaterThan(0);
  expect(quiet.changed_share).toBeLessThan(0.1);
  const out = join(folder, 'out');
  expect(readFileSync(join(out, 'neo.md'), 'utf8')).toBe(good('2027-01-05'));
  expect(readFileSync(join(out, 'neo.diff'), 'utf8')).toContain('+Last checked: 2027-01-05');
  const index = JSON.parse(readFileSync(join(out, 'index.json'), 'utf8'));
  expect(index.agents).toEqual([expect.objectContaining({ agent: 'neo', title: 'Data science, dashboards and metrics',
    commit: quiet.commit, key: 'neo.md', changed_share: quiet.changed_share })]);
  // The same page again commits nothing and still succeeds.
  expect(publishExpert(paths(write(good('2027-01-05')), 'run-3')).commit).toBeNull();
});

it('a page with a secret, a broken outline or a bad agent name is refused and leaves last week\'s page in place', () => {
  publishExpert(paths(write(good())));
  const head = git(bare(), 'rev-parse', 'main');
  expect(() => publishExpert(paths(write(good('2027-01-05', 'token LEAK here')), 'run-2'))).toThrow('wiki_secret_found');
  expect(() => publishExpert(paths(write(good('2027-01-05', 'BROKEN')), 'run-3'))).toThrow('wiki_scan_failed');
  expect(() => publishExpert(paths(write(good().replace('## Analysis', '## Notes')), 'run-4'))).toThrow('expert_outline_failed');
  expect(() => publishExpert({ ...paths(write(good()), 'run-5'), agent: '../index' })).toThrow('expert_path_refused');
  expect(git(bare(), 'rev-parse', 'main')).toBe(head);
});

it('a run refuses to write through a link committed in the wiki, and waits for no other writer of the clone', () => {
  publishExpert(paths(write(good())));
  rmSync(join(repo, 'experts', 'neo'), { recursive: true });
  symlinkSync(folder, join(repo, 'experts', 'neo'));
  git(repo, 'add', '-A');
  execFileSync('git', ['commit', '-q', '-m', 'link'], { cwd: repo, env: { ...process.env, ...identity } });
  git(repo, 'push', '-q', 'origin', 'HEAD:main');
  expect(() => publishExpert(paths(write(good('2027-01-05')), 'run-2'))).toThrow('expert_path_refused');
  const held = lock(repo);
  try {
    expect(() => publishExpert(paths(write(good('2027-01-12')), 'run-3'))).toThrow('wiki_locked');
  } finally {
    held.close();
  }
});

it('a run refuses a link at the page itself, even one whose target does not exist yet', () => {
  publishExpert(paths(write(good())));
  const outside = join(folder, 'outside.md');
  rmSync(join(repo, 'experts', 'neo', 'index.md'));
  symlinkSync(outside, join(repo, 'experts', 'neo', 'index.md'));
  git(repo, 'add', '-A');
  execFileSync('git', ['commit', '-q', '-m', 'link'], { cwd: repo, env: { ...process.env, ...identity } });
  git(repo, 'push', '-q', 'origin', 'HEAD:main');
  expect(() => publishExpert(paths(write(good('2027-01-05')), 'run-2'))).toThrow('expert_path_refused');
  expect(existsSync(outside)).toBe(false);
});

it('a run refuses to publish when an earlier expert commit wrote outside its own folder, so a misused key is seen', () => {
  publishExpert(paths(write(good())));
  writeFileSync(join(repo, 'index.md'), 'changed\n');
  git(repo, 'add', '-A');
  execFileSync('git', ['commit', '-q', '-m', 'stray'], { cwd: repo, env: { ...process.env, ...identity,
    GIT_AUTHOR_NAME: 'neo-expert', GIT_COMMITTER_NAME: 'neo-expert' } });
  git(repo, 'push', '-q', 'origin', 'HEAD:main');
  expect(() => publishExpert(paths(write(good('2027-01-05')), 'run-2'))).toThrow('expert_path_refused');
});

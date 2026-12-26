import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { FixedError } from './errors.js';
import type { Code } from './errors.js';
import { runId as runIdPattern } from './job.js';
import { log } from './runtime.js';
import { lock, secretScan } from './wiki.js';

// An agent's expert page: one markdown file it curates each week, committed by this program alone. The program calls
// no model. It reads the one file the agent's job wrote, checks it, and commits only experts/<agent>/index.md.

const agentName = /^[a-z][a-z0-9-]{0,31}$/;
const pageBytes = 65_536;
const maxReads = 10;

// The outline, in order. Optional sections may be absent; no other second-level heading is allowed.
const sections: readonly { title: string; required: boolean }[] = [
  { title: 'Ready to try', required: false },
  { title: 'My view', required: true },
  { title: 'What changed recently', required: true },
  { title: 'Analysis', required: true },
  { title: 'Future opportunities', required: true },
  { title: 'Making money', required: false },
  { title: 'What we need before we can sell', required: false },
  { title: 'Must reads', required: true },
  { title: 'Sources', required: true },
];

export type OutlineFailure = 'too_large' | 'no_title' | 'no_last_checked' | 'unknown_section' | 'section_order'
  | 'missing_section' | 'table' | 'html' | 'code' | 'link_not_https' | 'change_without_source' | 'too_many_reads';

const day = /\b\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])\b/;
// Markdown links and bare URLs; a page renders only https links.
const urls = /\]\(([^)\s]*)\)|\b([a-z][a-z0-9+.-]*:\/\/\S+)/gi;

// The page's rules, checked without a model. A failure is a fixed code, never page text. A page that changed only its
// "Last checked" date passes: curation may leave every section as it was.
export function outline(text: string): OutlineFailure[] {
  const failures = new Set<OutlineFailure>();
  if (Buffer.byteLength(text) > pageBytes) failures.add('too_large');
  const lines = text.split('\n');
  if (!/^# \S/.test(lines[0] ?? '')) failures.add('no_title');
  if (!lines.slice(1, 4).some((line) => /^Last checked: \d{4}-\d{2}-\d{2}$/.test(line))) failures.add('no_last_checked');
  const order = sections.map((section) => section.title);
  const seen: string[] = [];
  let current = '';
  let reads = 0;
  for (const line of lines) {
    const heading = /^## (.+?)\s*$/.exec(line);
    if (heading) {
      current = heading[1]!;
      if (!order.includes(current)) failures.add('unknown_section');
      else if (seen.length && order.indexOf(current) <= order.indexOf(seen.at(-1)!)) failures.add('section_order');
      seen.push(current);
      continue;
    }
    // A page is prose and lists. A code fence would hide headings, items and links from these rules.
    if (/^\s*(```|~~~)/.test(line)) failures.add('code');
    if (/^\s*\|/.test(line)) failures.add('table');
    if (/<[a-z!/]/i.test(line)) failures.add('html');
    for (const match of line.matchAll(urls)) {
      if (!/^https:\/\//i.test(match[1] ?? match[2] ?? '')) failures.add('link_not_https');
    }
    const item = /^\s*(?:[-*+]|\d+[.)]) /.test(line);
    if (item && current === 'What changed recently' && !(/https:\/\//i.test(line) && day.test(line))) {
      failures.add('change_without_source');
    }
    if (item && current === 'Must reads') reads += 1;
  }
  if (sections.some((section) => section.required && !seen.includes(section.title))) failures.add('missing_section');
  if (reads > maxReads) failures.add('too_many_reads');
  return [...failures];
}

type Paths = { repo: string; agent: string; file: string; scan: string; out: string; runId: string };

export function git(repo: string, code: Code, args: string[], env: Record<string, string> = {}): string {
  try {
    return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 120_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...env } });
  } catch (error) {
    throw new FixedError(code, error);
  }
}

// One row per agent page in the clone, from git's own record of the page's last commit.
function index(repo: string) {
  const root = join(repo, 'experts');
  const agents = existsSync(root) ? readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && agentName.test(entry.name) && existsSync(join(root, entry.name, 'index.md')))
    .map((entry) => entry.name).sort() : [];
  return agents.map((agent) => {
    const page = `experts/${agent}/index.md`;
    const [commit, updated] = git(repo, 'wiki_sync_failed', ['log', '-1', '--format=%H %cI', '--', page]).trim().split(' ');
    const title = (/^# (.+)$/m.exec(readFileSync(join(repo, page), 'utf8'))?.[1] ?? agent).slice(0, 200);
    return { agent, title, updated_utc: new Date(updated ?? 0).toISOString(), commit: commit ?? null, key: `${agent}.md` };
  });
}

// The share of last week's lines that this commit changed: a measure of churn, never a limit.
function changedShare(repo: string, page: string, before: string): number {
  const numstat = git(repo, 'wiki_commit_failed', ['diff', '--cached', '--numstat', '--', page]).trim();
  if (!numstat) return 0;
  const [added, deleted] = numstat.split(/\s+/).map(Number);
  const old = before ? before.split('\n').length : 0;
  return Math.round(Math.min(1, Math.max(added ?? 0, deleted ?? 0) / Math.max(old, 1)) * 1000) / 1000;
}

// Every earlier commit by an expert writer touched only its own folder. The credential can push anywhere in the repo,
// so this program checks its own history on each run and fails loudly if a commit strayed.
// Commits by a `<agent>-<role>` writer that touched anything outside `<folder>/<agent>/`.
export function strayCommits(repo: string, role: string, folder: string): string[] {
  const history = git(repo, 'wiki_sync_failed', ['log', '--format=%x00%H %an', '--name-only', '@{upstream}']);
  const stray: string[] = [];
  for (const entry of history.split('\0').filter(Boolean)) {
    const [head, ...files] = entry.trim().split('\n').filter(Boolean);
    const [hash, author] = (head ?? '').split(' ');
    const writer = new RegExp(`^([a-z][a-z0-9-]*)-${role}$`).exec(author ?? '');
    if (writer && files.some((file) => !file.startsWith(`${folder}/${writer[1]}/`))) stray.push(hash!);
  }
  return stray;
}

// Checks the agent's file, commits it as the only change to experts/<agent>/index.md, pushes, and writes the console's
// rendering to `out`: <agent>.md, <agent>.diff and index.json. Refuses everything else with a fixed code.
export function publishExpert(paths: Paths): { commit: string | null; changed_share: number } {
  const { repo, agent, runId } = paths;
  if (!agentName.test(agent)) throw new FixedError('expert_path_refused');
  if (!runIdPattern.test(runId)) throw new FixedError('invalid_run_id');
  const text = readFileSync(paths.file, 'utf8');
  const failures = outline(text);
  if (failures.length) {
    log.info({ event: 'expert_outline_failed', run_id: runId, agent, failures });
    throw new FixedError('expert_outline_failed');
  }
  secretScan(paths.scan, text);
  // The same lock as consolidation, so two writers never share a clone at once.
  const held = lock(repo);
  try {
    return publishLocked(paths, text);
  } finally {
    held.close();
  }
}

function publishLocked(paths: Paths, text: string): { commit: string | null; changed_share: number } {
  const { repo, agent, out, runId } = paths;
  git(repo, 'wiki_sync_failed', ['fetch', '-q']);
  git(repo, 'wiki_sync_failed', ['reset', '-q', '--hard', '@{upstream}']);
  git(repo, 'wiki_sync_failed', ['clean', '-q', '-fd']);
  const stray = strayCommits(repo, 'expert', 'experts');
  if (stray.length) {
    log.info({ event: 'expert_stray_commits', run_id: runId, agent, commits: stray });
    throw new FixedError('expert_path_refused');
  }
  const page = `experts/${agent}/index.md`;
  const target = join(repo, page);
  // A link committed in the wiki could point the write outside the clone.
  for (const path of ['experts', `experts/${agent}`, page]) {
    // lstat, not exists: a dangling link reads as absent to exists, and the write would follow it.
    if (lstatSync(join(repo, path), { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new FixedError('expert_path_refused');
    }
  }
  const before = existsSync(target) ? readFileSync(target, 'utf8') : '';
  mkdirSync(join(repo, 'experts', agent), { recursive: true });
  writeFileSync(target, text);
  git(repo, 'wiki_commit_failed', ['add', '--', page]);
  // The only path this program writes; anything else staged is refused before a commit exists.
  const staged = git(repo, 'wiki_commit_failed', ['diff', '--cached', '--name-only']).split('\n').filter(Boolean);
  if (staged.some((path) => path !== page)) throw new FixedError('expert_path_refused');
  const changed_share = changedShare(repo, page, before);
  const diff = git(repo, 'wiki_commit_failed', ['diff', '--cached', '--', page]);
  let commit: string | null = null;
  if (staged.length) {
    const who = `${agent}-expert`;
    git(repo, 'wiki_commit_failed', ['commit', '-q', '-m', `Curate ${page}\n\nRun ${runId}`], {
      GIT_AUTHOR_NAME: who, GIT_AUTHOR_EMAIL: `${who}@agens.invalid`,
      GIT_COMMITTER_NAME: who, GIT_COMMITTER_EMAIL: `${who}@agens.invalid` });
    git(repo, 'wiki_push_failed', ['push', '-q']);
    commit = git(repo, 'wiki_commit_failed', ['rev-parse', 'HEAD']).trim();
  }
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, `${agent}.md`), text);
  writeFileSync(join(out, `${agent}.diff`), diff);
  const rows = index(repo).map((row) => row.agent === agent ? { ...row, changed_share } : row);
  writeFileSync(join(out, 'index.json'), `${JSON.stringify({ generated_utc: new Date().toISOString(), agents: rows }, null, 2)}\n`);
  return { commit, changed_share };
}

function arg(value: string | boolean | undefined): string {
  if (typeof value !== 'string' || !value) throw new FixedError('missing_argument');
  return value;
}

// `wiki publish-expert --repo --agent --file --scan-config --out --run-id`. Returns whether it published.
export function publishCommand(args: string[]): boolean {
  const { values } = parseArgs({ args, options: { repo: { type: 'string' }, agent: { type: 'string' },
    file: { type: 'string' }, 'scan-config': { type: 'string' }, out: { type: 'string' }, 'run-id': { type: 'string' } } });
  const paths = { repo: arg(values.repo), agent: arg(values.agent), file: arg(values.file),
    scan: arg(values['scan-config']), out: arg(values.out), runId: arg(values['run-id']) };
  log.info({ event: 'expert_publish_started', run_id: paths.runId, agent: paths.agent });
  const { commit, changed_share } = publishExpert(paths);
  log.info({ event: 'expert_publish_finished', run_id: paths.runId, agent: paths.agent, status: 'published',
    committed: commit !== null, changed_share });
  return true;
}

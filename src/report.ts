import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { tool, type ToolSet } from 'ai';
import { z } from 'zod';
import { pinnedFile, type Config } from './config.js';
import { failure, FixedError, type Code } from './errors.js';
import { runId as runIdPattern } from './job.js';
import { log, wordCount as words } from './runtime.js';
import { lock, secretScan } from './wiki.js';

// A long answer saved as a report: the model writes it with the `report` tool, the tool checks and saves it to an
// outbox, and `wiki publish-reports` alone commits it to reports/<author>/ in the wiki. The tool's description is
// one line because tools go with every request; the operator's rules go to the model only when it starts a report.

type Reports = NonNullable<Config['reports']>;
const author = /^[a-z][a-z0-9-]{0,31}$/;
const reportFile = /^(\d{4}-\d{2}-\d{2}-[a-z0-9]+(?:-[a-z0-9]+)*)\.md$/;
// A first line that says why the report runs past the word limit lets it through; nothing else does.
const longer = /^Longer because: \S/;


function slug(title: string): string {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60).replace(/-+$/, '')
    || 'report';
}

// Checks a report and writes it to the outbox as Maildir delivers mail (a dot file renamed into place), so the
// publisher never reads half a report. Returns its file name.
export function saveReport(reports: Reports, scanConfig: string, by: string, held: string[],
                           report: { title: string; body: string }, date: string): string {
  const title = report.title.trim();
  const body = report.body.trim();
  if (!title || title.length > 120 || title.includes('\n') || !body) throw new FixedError('report_invalid');
  if (words(body) > reports.max_words && !longer.test(body)) throw new FixedError('report_too_long');
  const text = `# ${title}\n\n${by} · ${date}\n\n${body}\n`;
  if (held.some((value) => value !== '' && text.includes(value))) throw new FixedError('wiki_secret_found');
  secretScan(scanConfig, text);
  mkdirSync(reports.outbox_path, { recursive: true });
  let name = `${date}-${slug(title)}`;
  for (let n = 2; existsSync(join(reports.outbox_path, `${name}.md`)); n += 1) name = `${date}-${slug(title)}-${n}`;
  const temp = join(reports.outbox_path, `.${name}.md`);
  writeFileSync(temp, text, { flag: 'wx' });
  renameSync(temp, join(reports.outbox_path, `${name}.md`));
  return name;
}

export function reportTool(config: Config, held: () => string[], clock = () => new Date()): ToolSet {
  const reports = config.reports!;
  const wiki = config.wiki!;
  return {
    report: tool({
      description: 'Save a long answer as a report and get its link. Call it first with no arguments to get the rules.',
      inputSchema: z.object({ title: z.string().optional(), body: z.string().optional() }),
      execute: ({ title, body }) => {
        try {
          if (title === undefined && body === undefined) {
            const rules = pinnedFile(reports.rules_path, reports.rules_sha256, 'prompt_pin_mismatch');
            log.info({ event: 'report_started', author: wiki.author });
            return { rules, max_words: reports.max_words };
          }
          const name = saveReport(reports, wiki.secret_scan_config, wiki.author, held(),
            { title: title ?? '', body: body ?? '' }, clock().toISOString().slice(0, 10));
          log.info({ event: 'report_saved', author: wiki.author, words: words(body ?? '') });
          return { link: `${reports.link_base.replace(/\/+$/, '')}/${wiki.author}/${name}.md`,
            note: 'It is published within the hour. Reply with a short summary and this link.' };
        } catch (error) {
          const { error: code } = failure(error);
          log.warn({ event: 'report_refused', author: wiki.author, error: code });
          return { error: code, ...code === 'report_too_long' ? { max_words: reports.max_words } : {} };
        }
      },
    }),
  };
}

function git(repo: string, code: Code, args: string[], env: Record<string, string> = {}): string {
  try {
    return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 120_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...env } });
  } catch (error) {
    throw new FixedError(code, error);
  }
}

// Every earlier commit by a report writer touched only its own folder.
function strayCommits(repo: string): string[] {
  const history = git(repo, 'wiki_sync_failed', ['log', '--format=%x00%H %an', '--name-only', '@{upstream}']);
  const stray: string[] = [];
  for (const entry of history.split('\0').filter(Boolean)) {
    const [head, ...files] = entry.trim().split('\n').filter(Boolean);
    const [hash, name] = (head ?? '').split(' ');
    const writer = /^([a-z][a-z0-9-]{0,31})-reports$/.exec(name ?? '');
    if (writer && files.some((file) => !file.startsWith(`reports/${writer[1]}/`))) stray.push(hash!);
  }
  return stray;
}

type Publish = { repo: string; author: string; outbox: string; scan: string; runId: string };

// Commits every waiting report as one commit that touches only reports/<author>/, pushes it, and only then removes
// those files from the outbox. Returns how many it published. A report that fails the scan stays and fails the run.
export function publishReports({ repo, author: by, outbox, scan, runId }: Publish): number {
  if (!author.test(by)) throw new FixedError('report_path_refused');
  if (!runIdPattern.test(runId)) throw new FixedError('invalid_run_id');
  const files = existsSync(outbox) ? readdirSync(outbox).filter((file) => reportFile.test(file)).sort() : [];
  if (!files.length) return 0;
  const texts = files.map((file) => {
    if (lstatSync(join(outbox, file)).isSymbolicLink()) throw new FixedError('report_path_refused');
    const text = readFileSync(join(outbox, file), 'utf8');
    secretScan(scan, text);
    return text;
  });
  const held = lock(repo);
  try {
    git(repo, 'wiki_sync_failed', ['fetch', '-q']);
    git(repo, 'wiki_sync_failed', ['reset', '-q', '--hard', '@{upstream}']);
    git(repo, 'wiki_sync_failed', ['clean', '-q', '-fd']);
    const stray = strayCommits(repo);
    if (stray.length) {
      log.info({ event: 'report_stray_commits', run_id: runId, author: by, commits: stray });
      throw new FixedError('report_path_refused');
    }
    // A link committed in the wiki could point the write outside the clone.
    for (const path of ['reports', `reports/${by}`]) {
      if (lstatSync(join(repo, path), { throwIfNoEntry: false })?.isSymbolicLink()) {
        throw new FixedError('report_path_refused');
      }
    }
    mkdirSync(join(repo, 'reports', by), { recursive: true });
    const paths = files.map((file, i) => {
      const path = `reports/${by}/${file}`;
      if (lstatSync(join(repo, path), { throwIfNoEntry: false })?.isSymbolicLink()) {
        throw new FixedError('report_path_refused');
      }
      writeFileSync(join(repo, path), texts[i]!);
      return path;
    });
    git(repo, 'wiki_commit_failed', ['add', '--', ...paths]);
    const staged = git(repo, 'wiki_commit_failed', ['diff', '--cached', '--name-only']).split('\n').filter(Boolean);
    if (staged.some((path) => !paths.includes(path))) throw new FixedError('report_path_refused');
    if (staged.length) {
      const who = `${by}-reports`;
      git(repo, 'wiki_commit_failed', ['commit', '-q', '-m', `Add ${staged.length} report(s) by ${by}\n\nRun ${runId}`], {
        GIT_AUTHOR_NAME: who, GIT_AUTHOR_EMAIL: `${who}@agens.invalid`,
        GIT_COMMITTER_NAME: who, GIT_COMMITTER_EMAIL: `${who}@agens.invalid` });
      git(repo, 'wiki_push_failed', ['push', '-q']);
    }
  } finally {
    held.close();
  }
  for (const file of files) unlinkSync(join(outbox, file));
  return files.length;
}

function arg(value: string | boolean | undefined): string {
  if (typeof value !== 'string' || !value) throw new FixedError('missing_argument');
  return value;
}

// `wiki publish-reports --repo --author --outbox --scan-config --run-id`.
export function publishReportsCommand(args: string[]): boolean {
  const { values } = parseArgs({ args, options: { repo: { type: 'string' }, author: { type: 'string' },
    outbox: { type: 'string' }, 'scan-config': { type: 'string' }, 'run-id': { type: 'string' } } });
  const paths = { repo: arg(values.repo), author: arg(values.author), outbox: arg(values.outbox),
    scan: arg(values['scan-config']), runId: arg(values['run-id']) };
  log.info({ event: 'reports_publish_started', run_id: paths.runId, author: paths.author });
  const published = publishReports(paths);
  log.info({ event: 'reports_publish_finished', run_id: paths.runId, author: paths.author, published });
  return true;
}

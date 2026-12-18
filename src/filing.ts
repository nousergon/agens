import { Octokit } from '@octokit/rest';
import { secret } from './config.js';
import type { Config } from './config.js';
import type { Event } from './events.js';
import type { State } from './state.js';

export type Ask = { repo: string | undefined; title: string; body: string };
export type Filing = {
  outcome: 'filed' | 'refused' | 'failed' | 'uncertain'; reason: string; reply: string; issue: number | null;
};
export type Filer = (event: Event, ask: Ask, signal: AbortSignal) => Promise<Filing>;
type GitHub = Pick<Octokit, 'paginate' | 'rest'>;

// Only an explicit command files: `file:`, `file issue:` or `file owner/repo:`, then a title line and a body.
const command = /^file(?: issue)?(?: ([\w.-]+\/[\w.-]+))?:(.*)(?:\n([\s\S]*))?$/i;
const maxTitle = 120;
const skewMs = 300_000;

export function parseAsk(text: string): Ask | undefined {
  const match = command.exec(text);
  if (match) return { repo: match[1]?.toLowerCase(), title: (match[2] ?? '').trim(), body: (match[3] ?? '').trim() };
}

const refuse = (reason: string, detail: string): Filing =>
  ({ outcome: 'refused', reason, reply: `Not filed (${reason}): ${detail}`, issue: null });

export const scripted: Filer = async () => refuse('scripted_event', 'scripted events never file issues.');

const normal = (title: string) => title.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();

// A backticked token containing a slash names a repository path; `./name` names a root file.
function paths(body: string): string[] {
  const named = [...body.matchAll(/`([^`\s]+)`/g)].map((match) => match[1] ?? '')
    .filter((token) => token.includes('/') && !token.includes('://'))
    .map((token) => token.replace(/^\.?\/+/, '').replace(/\/+$/, ''));
  return [...new Set(named)].filter(Boolean);
}

// A create that got no HTTP answer, or a 5xx, may have filed the issue.
const uncertainWrite = (error: unknown) => {
  const status = (error as { status?: unknown }).status;
  return typeof status !== 'number' || status >= 500;
};

const uncertain = (reason: string, detail: string): Filing => ({ outcome: 'uncertain', reason, issue: null,
  reply: `Filing outcome unknown (${reason}): ${detail} Ask again with the same title to check; it will not be filed twice.` });

// GitHub repository names are case-insensitive, so the claim, the allow list and the request use lowercase.
export function filer(config: Config, state: State, client?: GitHub): Filer {
  const filing = config.filing;
  if (!filing) return async () => refuse('filing_off', 'issue filing is not configured for this agent.');
  const github = client ?? new Octokit({ auth: secret(filing.token_env) });
  const users = filing.users ?? config.users;
  const repos = filing.repos.map((name) => name.toLowerCase());

  const exists = async (owner: string, repo: string, path: string, signal: AbortSignal) => {
    try {
      await github.rest.repos.getContent({ owner, repo, path, request: { signal } });
      return true;
    } catch (error) {
      if ((error as { status?: unknown }).status === 404) return false;
      throw error;
    }
  };

  return async (event, ask, signal) => {
    if (!users.includes(event.user)) return refuse('user_not_allowed', 'you are not on the filing list.');
    if (!ask.title || ask.title.length > maxTitle) {
      return refuse('invalid_title', `put a title of 1 to ${maxTitle} characters on the first line.`);
    }
    const target = ask.repo ?? repos[0] ?? '';
    if (!repos.includes(target)) return refuse('repo_not_allowed', `${target} is not a filing target.`);
    const [owner = '', repo = ''] = target.split('/');
    const key = `${target}\n${normal(ask.title)}`;
    const claim = state.claimFiling(key);
    if (!claim) return refuse('filing_in_progress', 'an ask with this title is being filed; ask again in a minute.');
    // The operation id in a hidden marker correlates a retry with an earlier write whose answer was lost.
    const marker = `<!-- agens-op: ${claim.op} -->`;
    let held = false;
    try {
      if (claim.attempts > 1) {
        let written: Array<{ body?: string | null; html_url: string; number: number }>;
        try {
          written = await github.paginate(github.rest.issues.listForRepo, { owner, repo, state: 'all', per_page: 100,
            since: new Date(claim.created_at - skewMs).toISOString(), request: { signal } });
        } catch {
          held = true;
          return uncertain('github_reconcile_failed', 'GitHub could not be read to confirm the earlier write.');
        }
        const landed = written.find((issue) => issue.body?.includes(marker));
        if (landed) return { outcome: 'filed', reason: 'reconciled', reply: `Filed ${landed.html_url}`, issue: landed.number };
      }
      const open = await github.paginate(github.rest.issues.listForRepo,
        { owner, repo, state: 'open', per_page: 100, request: { signal } });
      const duplicate = open.find((issue) => !issue.pull_request && normal(issue.title) === normal(ask.title));
      if (duplicate) return refuse('duplicate_issue', `an open issue has this title: ${duplicate.html_url}`);
      const found = await Promise.all(paths(ask.body).map(async (path) =>
        [path, await exists(owner, repo, path, signal)] as const));
      const missing = found.filter(([, present]) => !present).map(([path]) => path);
      if (missing.length) return refuse('missing_files', `these paths are not in ${target}: ${missing.join(', ')}`);
      if (signal.aborted) return refuse('deadline', 'the turn ran out before filing; ask again.');
      try {
        const { data } = await github.rest.issues.create({ owner, repo, title: ask.title,
          body: ask.body ? `${ask.body}\n\n${marker}` : marker,
          labels: filing.label ? [filing.label] : [], request: { signal } });
        return { outcome: 'filed', reason: 'filed', reply: `Filed ${data.html_url}`, issue: data.number };
      } catch (error) {
        if (!uncertainWrite(error)) throw error;
        held = true;
        return uncertain('github_write_uncertain', 'GitHub did not confirm the issue.');
      }
    } catch {
      return { outcome: 'failed', reason: 'github_request_failed', issue: null,
        reply: `Not filed (github_request_failed): check ${target} before asking again.` };
    } finally {
      state.settleFiling(key, held);
    }
  };
}

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Config } from '../src/config.js';
import { filer } from '../src/filing.js';
import { log, Runtime } from '../src/runtime.js';
import { State } from '../src/state.js';

const repo = 'example-org/example-repo';
const issueUrl = 'https://github.example/example-org/example-repo/issues/7';
const signal = new AbortController().signal;
let config: Config;
let state: State;
let info: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  config = {
    workspace: 'TEXAMPLE', app: 'AEXAMPLE', bot_user: 'UBOT', users: ['UREADER', 'UOTHER'], channels: [],
    state_path: ':memory:', context_path: 'role.md', context_sha256: '',
    router: { base_url: 'https://router.example/v1', key_env: 'EXAMPLE_KEY', models: ['example-model'] },
    filing: { repos: [repo], token_env: 'EXAMPLE_GITHUB_TOKEN' },
  };
  state = new State(config);
  info = vi.spyOn(log, 'info').mockImplementation(() => log);
});

afterEach(() => {
  state.close();
  vi.restoreAllMocks();
});

function github(open: Array<Record<string, unknown>> = [], present: string[] = [], failure = 404) {
  const create = vi.fn(async () => ({ data: { number: 7, html_url: issueUrl } }));
  const getContent = vi.fn(async ({ path }: { path: string }) => {
    if (!present.includes(path)) throw Object.assign(new Error('request failed'), { status: failure });
  });
  const paginate = vi.fn(async () => open);
  const client = { paginate, rest: { issues: { listForRepo: vi.fn(), create }, repos: { getContent } } };
  return { create, getContent, paginate, client: client as unknown as Parameters<typeof filer>[1] };
}

async function ask(text: string, gh = github(), user = 'UREADER', eventId = 'example-event', db = state) {
  const answer = vi.fn();
  const runtime = new Runtime(config, db, answer, vi.fn(), filer(config, gh.client));
  const result = await runtime.receive({ event_id: eventId, team_id: 'TEXAMPLE', api_app_id: 'AEXAMPLE',
    event: { type: 'message', channel: 'DREADER', channel_type: 'im', user, ts: '1.000', text } }, signal);
  expect(answer).not.toHaveBeenCalled();
  return result?.reply;
}

it('filing_off_without_config', async () => {
  delete config.filing;
  expect(await ask('file: Example title')).toMatch(/^Not filed \(filing_off\)/);
});

it('unlisted_user_cannot_file', async () => {
  config.filing = { repos: [repo], token_env: 'EXAMPLE_GITHUB_TOKEN', users: ['UREADER'] };
  const gh = github();
  expect(await ask('file: Example title', gh, 'UOTHER')).toMatch(/^Not filed \(user_not_allowed\)/);
  expect(gh.create).not.toHaveBeenCalled();
});

it('empty_or_overlong_title_is_refused', async () => {
  expect(await ask('file:\nBody only')).toMatch(/^Not filed \(invalid_title\)/);
  expect(await ask(`file: ${'x'.repeat(121)}`, github(), 'UREADER', 'example-long')).toMatch(/\(invalid_title\)/);
});

it('unlisted_repo_is_refused', async () => {
  expect(await ask('file other-org/other-repo: Example title')).toBe(
    'Not filed (repo_not_allowed): other-org/other-repo is not a filing target.');
});

it('duplicate_ask_is_refused_with_reply', async () => {
  const gh = github([
    { title: 'Example title', html_url: 'https://github.example/pull/1', pull_request: {} },
    { title: '  EXAMPLE   title ', html_url: 'https://github.example/issues/2' },
  ]);
  expect(await ask('file issue: Example Title', gh)).toBe(
    'Not filed (duplicate_issue): an open issue has this title: https://github.example/issues/2');
  expect(gh.paginate).toHaveBeenCalledWith(expect.anything(),
    { owner: 'example-org', repo: 'example-repo', state: 'open', per_page: 100 });
  expect(gh.create).not.toHaveBeenCalled();
});

it('missing_named_file_is_refused', async () => {
  const gh = github([], ['src/present.ts']);
  const body = 'See `src/present.ts`, `./src/present.ts`, `docs/missing.md/`, `https://example.com/a` and `name`.';
  expect(await ask(`file: Example title\n${body}`, gh)).toBe(
    `Not filed (missing_files): these paths are not in ${repo}: docs/missing.md`);
  expect(gh.getContent).toHaveBeenCalledTimes(2);
  expect(gh.create).not.toHaveBeenCalled();
});

it('github_error_is_reported_not_filed', async () => {
  const gh = github([], [], 500);
  expect(await ask('file: Example title\nSee `src/app.ts`', gh)).toMatch(/^Not filed \(github_request_failed\)/);
  expect(info).toHaveBeenCalledWith(expect.objectContaining({ event: 'filing_finished', outcome: 'failed' }));
  expect(gh.create).not.toHaveBeenCalled();
});

it('files_an_allowed_ask_to_the_named_repo_with_label', async () => {
  config.filing = { repos: [repo, 'example-org/second-repo'], token_env: 'EXAMPLE_GITHUB_TOKEN', label: 'agent' };
  const gh = github([{ title: 'Other', html_url: 'https://github.example/issues/3' }], ['src/app.ts']);
  const title = 'x'.repeat(120);
  await ask(`File example-org/second-repo: ${title}\nSee \`src/app.ts\`.`, gh);
  expect(gh.create).toHaveBeenCalledExactlyOnceWith({ owner: 'example-org', repo: 'second-repo', title,
    body: 'See `src/app.ts`.', labels: ['agent'] });
  expect(info).toHaveBeenCalledWith({ event: 'filing_finished', event_id: 'example-event', outcome: 'filed',
    reason: 'filed', issue: 7 });
});

it('redelivered_event_files_once', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'agens-filing-'));
  config.state_path = join(folder, 'state.db');
  const [first, second] = [new State(config), new State(config)];
  const gh = github();
  try {
    const text = 'file: Example title';
    await Promise.all([ask(text, gh, 'UREADER', 'example-event', first), ask(text, gh, 'UREADER', 'example-event', second)]);
    expect(await ask(text, gh, 'UREADER', 'example-event', second)).toBe(`Filed ${issueUrl}`);
    expect(gh.create).toHaveBeenCalledOnce();
    expect(first.result('example-event')).toMatchObject({ status: 'delivered', error: null });
  } finally {
    first.close();
    second.close();
    rmSync(folder, { recursive: true });
  }
});

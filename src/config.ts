import { createHash } from 'node:crypto';
import { accessSync, constants, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { FixedError } from './errors.js';
import type { Code } from './errors.js';

const nonempty = z.string().trim().min(1);
export const defaultLeadGap = 20;
export const leadModelChain = z.array(nonempty).min(1);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const envName = z.string().regex(/^[A-Z_][A-Z0-9_]*$/);
const id = z.string().regex(/^[A-Z0-9]+$/);
const text = (max: number) => z.string().max(max).regex(/\S/);
// A local or HTTPS endpoint, with no credentials, query or fragment in the URL.
const endpoint = z.url({ protocol: /^https?$/ }).refine((value) => {
  const url = URL.parse(value);
  if (!url) return false;
  const safeTransport = url.protocol === 'https:' || ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  return safeTransport && !url.username && !url.password && !url.search && !url.hash;
});
// A hostname the sandbox's proxy may reach, optionally a `*.` wildcard: no scheme, port or path.
const host = z.string().regex(/^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/);
const absolute = z.string().regex(/^\//);
// The real path. Of one that does not exist yet, the folders that do are resolved, so a symlink cannot hide nesting.
function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    const whole = resolve(path);
    return dirname(whole) === whole ? whole : join(real(dirname(whole)), basename(whole));
  }
}
function outsidePath(path: string, root: string): boolean {
  const rel = relative(root, path);
  return rel === '..' || rel.startsWith(`..${sep}`);
}

// Consolidation cleans the clone of untracked files, which would delete an inbox inside it.
export function outside(path: string, root: string): boolean {
  return outsidePath(real(path), real(root));
}
// Neither path lies inside the other.
const disjointPaths = (isOutside: typeof outside) => (a: string, b: string) => isOutside(a, b) && isOutside(b, a);

// A job or teammate name: also a folder name in the wiki and part of a git author name.
export const namePattern = /^[a-z][a-z0-9-]*$/;
const jobName = z.string().regex(namePattern);
// owner/name, never '.' or '..' as the name, so a repo can never step outside its API path.
const login = z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\[bot\])?$/);
export const repoName = z.string().regex(/^[A-Za-z0-9-]+\/(?!\.\.?$)[A-Za-z0-9_.-]+$/);
export const unitName = z.string().max(255).regex(/^[A-Za-z0-9_.:-]+(?:@[A-Za-z0-9_.:@-]+)?\.service$/);
function fail(ctx: z.RefinementCtx, paths: readonly (readonly PropertyKey[])[]): void {
  for (const path of paths) ctx.addIssue({ code: 'custom', path: [...path], message: 'invalid_config' });
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
// Whole-config rules still name their fields when a base field already failed.
const whenInvalid = { when: () => true };

const slack = z.object({ bot_token_env: envName, app_token_env: envName });
// Before deployment the pins and their paths may be absent, and path comparisons must stay lexical.
const configSchema = <T extends z.ZodString | z.ZodOptional<z.ZodString>>(
  deployPath: T, pin: T, apart: (a: string, b: string) => boolean,
) => z.object({
  workspace: id,
  app: id,
  bot_user: id,
  users: z.tuple([id], id),
  channels: z.array(id),
  context_path: deployPath,
  context_sha256: pin,
  policy_context_path: nonempty.optional(),
  policy_context_sha256: digest.optional(),
  state_path: nonempty,
  health_path: nonempty.optional(),
  // Opt-in: one private trace file for each call of a model. A lead's goes to `leads.run.out_path`.
  traces_path: absolute.optional(),
  router: z.strictObject({
    base_url: endpoint,
    key_env: envName,
    model: nonempty,
  }),
  model_picker: z.strictObject({ choosers: z.tuple([id], id) }).optional(),
  // Opt-in: reading a thread needs the bot's history scopes, which an existing install may lack.
  thread_history: z.strictObject({
    max_messages: z.int().min(1).max(200),
    max_chars: z.int().min(1000).max(200_000),
  }).optional(),
  // Absent: no tools, and each reply is one model call. The limits are runaway backstops, not budgets.
  bash: z.strictObject({
    workdir: absolute,
    timeout_s: z.int().min(1).max(600).default(60),
    memory_mb: z.int().min(64).max(65_536).default(2048),
    max_steps: z.int().min(1).max(50).default(20),
    allow_hosts: z.array(host).default([]),
    // NAME inside the sandbox: the credential variable whose value (NAME or NAME_FILE) it receives.
    env: z.record(envName, envName).default({}),
    // A GitHub App whose short-lived, read-only installation token the sandbox receives as `target`; its key stays here.
    github_app: z.strictObject({
      app_id_env: envName,
      private_key_env: envName,
      owner: z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/),
      permissions: z.record(z.string().regex(/^[a-z_]+$/), z.literal('read'))
        .refine((permissions) => Object.keys(permissions).length > 0),
      repositories: z.array(z.string().regex(/^[A-Za-z0-9._-]{1,100}$/)).min(1).optional(),
      target: envName.default('GH_TOKEN'),
    }).optional(),
    // /usr, and from /etc only what TLS, name lookup and user lookup read: never the agent's own config there.
    read_paths: z.array(absolute).default(['/usr', '/etc/ssl', '/etc/ca-certificates', '/etc/resolv.conf',
      '/etc/nsswitch.conf', '/etc/hosts', '/etc/passwd', '/etc/group', '/etc/alternatives']),
  }).optional(),
  todo: z.strictObject({
    // Named by the operator, because its whole content is replaced. The program neither looks for a canvas nor makes one.
    canvas: id, channel: id, items_path: nonempty, title: nonempty.default('To-do list'),
    // One command for all merges, in place of each row's own: the owner's pull requests follow it as
    // `repository/number`.
    merge: z.strictObject({ owner: z.string().regex(/^[\w-]+$/), command: nonempty.regex(/^[^\r\n`]+$/), note: nonempty.regex(/^[^\r\n`]+$/) }).optional(),
    tell: z.strictObject({
      users: z.tuple([id], id),
      timezone: nonempty.refine((timeZone) => {
        try { new Intl.DateTimeFormat('en', { timeZone }); return true; } catch { return false; }
      }),
      from_hour: z.int().min(0).max(23), to_hour: z.int().min(1).max(24), every_minutes: z.int().positive(),
    }).refine(({ from_hour, to_hour }) => from_hour < to_hour),
  }).optional(),
  // Scheduled posts. An operator's timer runs the job command; each prompt is pinned like the role.
  // A job may add hosts and credentials to the sandbox and raise its own step and time limits; the live agent never
  // gets them, because only `forJob` merges them in.
  // `teammates`: other agents' bots that may also be in the job's channel, and so may read its post.
  // `quiet`: the job posts only what a person must read. The reply NOTHING posts nothing, and its unattended writes get no card.
  // `on_return`: one of `users`, with `quiet` and with `bash`, where the scheduled runs keep their notes. Only the run that `serve` starts when they are back after an absence posts; the scheduled ones never do.
  jobs: z.record(jobName, z.strictObject({ channel: id, teammates: z.array(id).optional(), on_return: id.optional(), prompt_path: deployPath,
    prompt_sha256: pin, quiet: z.boolean().optional(),
    timeout_s: z.int().min(10).max(3600).default(120),
    bash: z.strictObject({ allow_hosts: z.array(host).default([]), env: z.record(envName, envName).default({}),
      max_steps: z.int().min(1).max(50).optional() }).optional() })).optional(),
  // Follow-ups the serving agent may promise. The limit only stops a runaway loop.
  reminders: z.strictObject({ max_open: z.int().min(1).max(1000).default(50) }).optional(),
  // Writes outside Slack. Only `agens act` reads github_token_file; a process that calls the model
  // refuses to start while it can read that file.
  approvals: z.strictObject({
    approvers: z.tuple([id], id),
    repos: z.tuple([repoName], repoName),
    units: z.array(unitName).default([]).optional(),
    outbox_path: nonempty,
    expire_minutes: z.int().min(1).max(10_080),
    // Without it, GitHub writes need the host folder in leads.run.
    github_token_file: nonempty.optional(),
    github_api_url: endpoint.default('https://api.github.com'),
    // Off unless enabled: listed issue kinds share one limit, up to max_per_hour.
    unattended: z.strictObject({
      enabled: z.boolean(),
      kinds: z.array(z.enum(['github_issue_create', 'github_issue_comment', 'github_issue_edit'])).optional(),
      max_per_hour: z.int().min(1).max(1000).default(30),
      // The header's first word and last clause, around the proposal id and hash.
      tag: z.string().regex(/^[a-z][a-z0-9-]*$/).default('agent-instruction'),
      attribution: text(200).default("the agent's own words, not a person's approval"),
    }).optional(),
  }).optional(),
  // The shared teammates wiki. This teammate's inbox is inbox_path/author; consolidation's prompt is pinned like a job's.
  // secret_scan_config is the gitleaks rules file every consolidation scans its staged pages with before it pushes.
  // notes_bytes caps the teammates' notes added to each request, newest first.
  wiki: z.strictObject({ repo_path: deployPath, inbox_path: deployPath, prompt_path: deployPath, prompt_sha256: pin,
    author: jobName, secret_scan_config: nonempty, notes_bytes: z.int().min(0).max(65_536).default(8192) }).optional(),
  // Track leads, one run at a time per listed track. Only `agens lead` reads a track's token_file; a process that
  // calls the model refuses to start while it can read one. Track comments are read with `bash.github_app`'s
  // read-only token. A track's lease is held from the start until its run's own "stopped at" line, by one of
  // `authors`, or a person's settle. A teammate asks for a start with a `lead_start` proposal for a listed track.
  leads: z.strictObject({
    // `routine`: a Claude Code routine fired with its own token. `api`: a run of this image's model on this server
    // (`agens lead run`), which holds no credential of its own.
    tracks: z.array(z.discriminatedUnion('runner', [
      z.strictObject({ runner: z.literal('routine'), repo: repoName, number: z.int().min(1), fire_url: endpoint,
        token_file: nonempty }),
      z.strictObject({ runner: z.literal('api'), repo: repoName, number: z.int().min(1),
        repos: z.array(repoName).min(1).max(10).optional() }).refine(({ repo, repos = [] }) =>
        new Set([repo, ...repos].map((name) => name.toLowerCase())).size === repos.length + 1, { path: ['repos'] }),
    ])).max(50),
    // For `api` tracks: the lead's pinned brief, its run deadline, and the folder its starts and results are written
    // to for the host, which starts each run and applies its plan through the operator's bot.
    // `max_steps` is the run's tool-call limit in place of `bash.max_steps`.
    run: z.strictObject({ brief_path: deployPath, brief_sha256: pin, timeout_s: z.int().min(60).max(3600).default(2700),
      out_path: absolute, workdir: absolute, max_steps: z.int().min(1).max(50).default(50) }).optional(),
    authors: z.tuple([login], login),
    builders: z.array(login).default([]).optional(),
    live_path: absolute.optional(),
    stuck_path: absolute.optional(),
    gap_minutes: z.int().min(1).max(1440).default(defaultLeadGap).optional(),
    silent_minutes: z.int().min(10).max(2880).default(240),
    // `agent`: the program posts no question or failure of a lead; the agent reads them in `lead list` and tells the person.
    notices: z.enum(['channel', 'agent']).optional(),
    // Live runs across all tracks: a backstop against runaway spend, raised once measured runs show headroom.
    max_live: z.int().min(1).max(10).default(1),
    // Runs of one track within 24 hours under a dated start: the same kind of backstop.
    max_runs_per_day: z.int().min(1).max(288).default(40),
  }).superRefine(({ tracks }, ctx) => {
    if (new Set(tracks.map(({ repo, number }) => `${repo}#${number}`)).size !== tracks.length) {
      fail(ctx, [['tracks']]);
    }
  }).superRefine(({ tracks, run }, ctx) => {
    if (!run && tracks.some((track) => track.runner !== 'routine')) fail(ctx, [['run'], ['tracks']]);
  }).optional(),
  slack: z.unknown().optional(),
  // How long one Slack request may run before it stops with a plain notice. The backstop on a stuck request; the
  // step limit and the router's budget bound its cost.
  reply_deadline_s: z.int().min(60).max(1800).optional(),
  // A Slack reply longer than this many words goes back to the model once, asking for a short reply that links a
  // report. The second reply is sent whatever its length: a reply is never cut.
  reply_max_words: z.int().min(50).max(2000).optional(),
  // Long answers saved as reports. The model gets the operator's pinned rules only when it starts one (the `report`
  // tool's description is one line, sent with every request); saved reports wait in outbox_path until
  // `wiki publish-reports` commits them to reports/<author>/ in the wiki. link_base + /<author>/<name>.md is the
  // address a reply links.
  reports: z.strictObject({ rules_path: nonempty, rules_sha256: digest, outbox_path: absolute, link_base: endpoint,
    max_words: z.int().min(100).max(5000).default(900), publish_wait_s: z.int().min(0).max(120).default(0) }).optional(),
}).superRefine((config, ctx) => {
  if (!config.todo) return;
  if (!config.channels.includes(config.todo.channel)) fail(ctx, [['todo', 'channel'], ['channels']]);
  if (!config.todo.tell.users.every((user) => config.users.includes(user))) {
    fail(ctx, [['todo', 'tell', 'users'], ['users']]);
  }
}).superRefine((config, ctx) => {
  if (!isRecord(config)) return;
  const path = config.policy_context_path;
  const hash = config.policy_context_sha256;
  if ((path === undefined) !== (hash === undefined)) {
    const presentValid = path !== undefined
      ? nonempty.safeParse(path).success
      : hash !== undefined && digest.safeParse(hash).success;
    if (presentValid) fail(ctx, [['policy_context_path'], ['policy_context_sha256']]);
  }
}, whenInvalid)
// A lead reads its track's comments with the App's token, so the App must grant issues read.
.superRefine((config, ctx) => {
  if (!isRecord(config)) return;
  const leads = isRecord(config.leads) ? config.leads : undefined;
  if (!leads || !Array.isArray(leads.tracks) || !Array.isArray(leads.authors)) return;
  const bash = isRecord(config.bash) ? config.bash : undefined;
  const app = bash && isRecord(bash.github_app) ? bash.github_app : undefined;
  const permissions = app && isRecord(app.permissions) ? app.permissions : undefined;
  if (permissions?.issues !== 'read') {
    fail(ctx, [['leads'], ['bash', 'github_app', 'permissions', 'issues']]);
  }
}, whenInvalid)
// A start is proposed like any other write, so approvals must cover every repository a track can plan for.
.superRefine((config, ctx) => {
  if (!isRecord(config)) return;
  const leads = isRecord(config.leads) ? config.leads : undefined;
  const approvals = isRecord(config.approvals) ? config.approvals : undefined;
  if (Array.isArray(approvals?.units) && approvals.units.length && !leads?.run) {
    fail(ctx, [['approvals', 'units'], ['leads', 'run']]);
  }
  if (!leads || !Array.isArray(leads.tracks) || !approvals || !Array.isArray(approvals.repos)) return;
  const repos = approvals.repos;
  const repoNames: string[] = [];
  for (const track of leads.tracks) {
    if (!isRecord(track) || typeof track.repo !== 'string') return;
    repoNames.push(track.repo);
    if (track.runner === 'api' && Array.isArray(track.repos)) repoNames.push(...track.repos);
  }
  if (!repoNames.every((repo) => repos.includes(repo))) {
    fail(ctx, [['leads', 'tracks'], ['approvals', 'repos']]);
  }
}, whenInvalid)
.superRefine((config, ctx) => {
  if (!isRecord(config)) return;
  const picker = isRecord(config.model_picker) ? config.model_picker : undefined;
  const users = Array.isArray(config.users) ? config.users : undefined;
  if (!picker || !Array.isArray(picker.choosers) || !users) return;
  const choosers: string[] = [];
  for (const user of picker.choosers) {
    if (typeof user !== 'string') return;
    choosers.push(user);
  }
  if (!choosers.every((user) => users.includes(user))) {
    fail(ctx, [['model_picker', 'choosers'], ['users']]);
  }
}, whenInvalid)
// The health beat is what keeps the picker's router list fresh, so a picker needs it.
.superRefine((config, ctx) => {
  if (!isRecord(config)) return;
  const picker = isRecord(config.model_picker) ? config.model_picker : undefined;
  if (!picker || !Array.isArray(picker.choosers) || picker.choosers.length === 0
    || !picker.choosers.every((user) => typeof user === 'string')) return;
  if (config.health_path === undefined) fail(ctx, [['model_picker'], ['health_path']]);
}, whenInvalid)
// The router key, the Slack tokens and the GitHub App's credentials never enter the sandbox, whatever name they are given there.
.superRefine((config, ctx) => {
  if (!isRecord(config)) return;
  const bash = isRecord(config.bash) ? config.bash : undefined;
  const env = bash && isRecord(bash.env) ? bash.env : undefined;
  if (!bash || !env) return;
  const sources = Object.values(env);
  const router = isRecord(config.router) ? config.router : undefined;
  if (router && typeof router.key_env === 'string' && sources.includes(router.key_env)) {
    fail(ctx, [['bash', 'env'], ['router', 'key_env']]);
  }
  const slackNames = slack.partial().safeParse(config.slack);
  if (slackNames.success && Object.values(slackNames.data).some((name) => name !== undefined && sources.includes(name))) {
    fail(ctx, [['bash', 'env'], ['slack']]);
  }
  const app = isRecord(bash.github_app) ? bash.github_app : undefined;
  if (app && typeof app.app_id_env === 'string' && sources.includes(app.app_id_env)) {
    fail(ctx, [['bash', 'env'], ['bash', 'github_app', 'app_id_env']]);
  }
  if (app && typeof app.private_key_env === 'string' && sources.includes(app.private_key_env)) {
    fail(ctx, [['bash', 'env'], ['bash', 'github_app', 'private_key_env']]);
  }
}, whenInvalid)
// The minted token is the only value its name carries into the sandbox, and no entry replaces the variables the
// sandbox sets itself.
.superRefine((config, ctx) => {
  if (!isRecord(config)) return;
  const bash = isRecord(config.bash) ? config.bash : undefined;
  const env = bash && isRecord(bash.env) ? bash.env : undefined;
  const app = bash && isRecord(bash.github_app) ? bash.github_app : undefined;
  if (env && app && typeof app.target === 'string' && app.target in env) {
    fail(ctx, [['bash', 'github_app', 'target'], ['bash', 'env']]);
  }
}, whenInvalid)
.superRefine((config, ctx) => {
  if (!isRecord(config)) return;
  const bash = isRecord(config.bash) ? config.bash : undefined;
  if (!bash) return;
  const env = isRecord(bash.env) ? bash.env : undefined;
  const app = isRecord(bash.github_app) ? bash.github_app : undefined;
  const reserved = ['PATH', 'HOME', 'LANG'];
  if (env && Object.keys(env).some((name) => reserved.includes(name))) fail(ctx, [['bash', 'env']]);
  if (app && typeof app.target === 'string' && reserved.includes(app.target)) fail(ctx, [['bash', 'github_app', 'target']]);
}, whenInvalid)
.superRefine((config, ctx) => {
  if (!isRecord(config)) return;
  const channels = Array.isArray(config.channels) ? config.channels : undefined;
  const jobs = isRecord(config.jobs) ? config.jobs : undefined;
  if (!channels || !jobs) return;
  for (const [name, job] of Object.entries(jobs)) {
    if (!isRecord(job)) continue;
    if (typeof job.channel === 'string' && !channels.includes(job.channel)) fail(ctx, [['jobs', name, 'channel']]);
    if (typeof job.on_return === 'string' && (job.quiet !== true || !isRecord(config.bash) || !(Array.isArray(config.users) && config.users.includes(job.on_return)))) {
      fail(ctx, [['jobs', name, 'on_return']]);
    }
  }
}, whenInvalid)
.superRefine((config, ctx) => {
  if (!isRecord(config) || config.bash !== undefined) return;
  // Without `bash` the model has no tool loop.
  if (config.reminders !== undefined) fail(ctx, [['bash'], ['reminders']]);
  const jobs = isRecord(config.jobs) ? config.jobs : undefined;
  if (!jobs) return;
  for (const [name, job] of Object.entries(jobs)) {
    if (isRecord(job) && job.bash !== undefined) fail(ctx, [['bash'], ['jobs', name, 'bash']]);
  }
}, whenInvalid)
.superRefine((config, ctx) => {
  if (!isRecord(config)) return;
  const approvals = isRecord(config.approvals) ? config.approvals : undefined;
  const approvers = approvals && Array.isArray(approvals.approvers) ? approvals.approvers : undefined;
  const users = Array.isArray(config.users) ? config.users : undefined;
  if (!approvers || !users) return;
  const names: string[] = [];
  for (const user of approvers) {
    if (typeof user !== 'string') return;
    names.push(user);
  }
  if (!names.every((user) => users.includes(user))) {
    fail(ctx, [['approvals', 'approvers'], ['users']]);
  }
}, whenInvalid)
// Disjoint both ways: every author inbox is under the inbox root, so none can resolve into the clone,
// where cleaning it would delete the notes.
.superRefine((config, ctx) => {
  if (!isRecord(config)) return;
  const wiki = isRecord(config.wiki) ? config.wiki : undefined;
  if (!wiki || typeof wiki.inbox_path !== 'string' || typeof wiki.repo_path !== 'string'
    || !wiki.inbox_path.trim() || !wiki.repo_path.trim()) return;
  if (!apart(wiki.inbox_path, wiki.repo_path)) {
    fail(ctx, [['wiki', 'inbox_path'], ['wiki', 'repo_path']]);
  }
}, whenInvalid)
// A lead run's sandbox folder and the folder the host reads its results from lie outside the teammate's sandbox
// folder and each other, so no request of the teammate's can change a lead's run folder or what the host applies.
.superRefine((config, ctx) => {
  if (!isRecord(config)) return;
  const leads = isRecord(config.leads) ? config.leads : undefined;
  const run = leads && isRecord(leads.run) ? leads.run : undefined;
  const bash = isRecord(config.bash) ? config.bash : undefined;
  if (!run || !bash || typeof run.workdir !== 'string' || typeof run.out_path !== 'string'
    || typeof bash.workdir !== 'string' || !run.workdir.startsWith('/') || !run.out_path.startsWith('/')
    || !bash.workdir.startsWith('/')) return;
  if (!(apart(run.workdir, bash.workdir) && apart(run.out_path, bash.workdir)
    && apart(run.out_path, run.workdir))) {
    fail(ctx, [['leads', 'run', 'workdir'], ['leads', 'run', 'out_path'], ['bash', 'workdir']]);
  }
}, whenInvalid)
// A trace holds what every person wrote and every tool returned, so no sandbox may read the folder. The wiki's clone
// is no place for it either: a sync deletes untracked files there, and consolidation commits and pushes them.
.superRefine((config, ctx) => {
  if (!isRecord(config) || typeof config.traces_path !== 'string' || !config.traces_path.startsWith('/')) return;
  const traces = config.traces_path;
  const bash = isRecord(config.bash) ? config.bash : undefined;
  const leads = isRecord(config.leads) ? config.leads : undefined;
  const run = leads && isRecord(leads.run) ? leads.run : undefined;
  const inside = (path: unknown) => typeof path === 'string' && path.startsWith('/') && !apart(traces, path);
  if (inside(bash?.workdir)) fail(ctx, [['traces_path'], ['bash', 'workdir']]);
  if (Array.isArray(bash?.read_paths) && bash.read_paths.some(inside)) fail(ctx, [['traces_path'], ['bash', 'read_paths']]);
  if (inside(run?.workdir)) fail(ctx, [['traces_path'], ['leads', 'run', 'workdir']]);
  const wiki = isRecord(config.wiki) ? config.wiki : undefined;
  if (typeof wiki?.repo_path === 'string' && !apart(traces, wiki.repo_path)) fail(ctx, [['traces_path'], ['wiki', 'repo_path']]);
}, whenInvalid)
// The sandbox writes only its workdir, so keeping the two apart means no command can change any teammate's note.
.superRefine((config, ctx) => {
  if (!isRecord(config)) return;
  const wiki = isRecord(config.wiki) ? config.wiki : undefined;
  const bash = isRecord(config.bash) ? config.bash : undefined;
  if (!wiki || !bash || typeof wiki.inbox_path !== 'string' || !wiki.inbox_path.trim()
    || typeof bash.workdir !== 'string' || !bash.workdir.startsWith('/')) return;
  if (!apart(wiki.inbox_path, bash.workdir)) {
    fail(ctx, [['wiki', 'inbox_path'], ['bash', 'workdir']]);
  }
}, whenInvalid)
// Reports go to the wiki under its author and pass its secret scan, and only the tool writes the outbox: a tool that
// the model calls needs bash's toolbox, and no sandbox command can place a file in the outbox or the clone.
.superRefine((config, ctx) => {
  if (!isRecord(config)) return;
  const reports = isRecord(config.reports) ? config.reports : undefined;
  if (!reports || typeof reports.outbox_path !== 'string' || !reports.outbox_path.startsWith('/')) return;
  const wikiPresent = config.wiki !== undefined;
  const bashPresent = config.bash !== undefined;
  const wiki = isRecord(config.wiki) ? config.wiki : undefined;
  const bash = isRecord(config.bash) ? config.bash : undefined;
  if ((wikiPresent && !wiki) || (bashPresent && !bash)) return;
  if (!wiki || !bash) {
    const paths: string[][] = [['reports', 'outbox_path']];
    if (wiki) paths.push(['wiki', 'repo_path'], ['wiki', 'inbox_path']); else paths.push(['wiki']);
    if (bash) paths.push(['bash', 'workdir']); else paths.push(['bash']);
    fail(ctx, paths);
    return;
  }
  if (typeof bash.workdir !== 'string' || !bash.workdir.startsWith('/')) return;
  const paths = [['reports', 'outbox_path'], ['bash', 'workdir']];
  let separate = apart(reports.outbox_path, bash.workdir);
  for (const key of ['repo_path', 'inbox_path'] as const) {
    const path = wiki[key];
    if (typeof path !== 'string' || !path.trim()) continue;
    paths.push(['wiki', key]);
    if (!apart(reports.outbox_path, path)) separate = false;
  }
  if (!separate) fail(ctx, paths);
}, whenInvalid);

const schema = configSchema(nonempty, digest, disjointPaths(outside));
const checkSchema = configSchema(nonempty.optional(), digest.optional(), disjointPaths(outsidePath))
  .strict().safeExtend({ slack: slack.strict().optional() });

export type Config = z.infer<typeof schema>;

export function configJsonSchema() {
  return z.toJSONSchema(schema, { io: 'input', target: 'draft-7' });
}

// A Slack request's deadline when `reply_deadline_s` is not set.
export const REPLY_DEADLINE_S = 120;

export function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8'));
}

// The write token belongs to `agens act` alone. A process that calls the model, and any sandbox it
// starts as the same user, must not be able to read it, so the file must be unreadable to this uid.
export function refuseReadableWriteToken(config: Config): void {
  for (const path of [config.approvals?.github_token_file, ...(config.leads?.tracks ?? []).flatMap((t) => t.runner === 'routine' ? [t.token_file] : [])]) {
    if (!path) continue;
    try {
      accessSync(path, constants.R_OK);
    } catch {
      continue;
    }
    throw new FixedError('write_token_readable');
  }
}

function configFields(issues: readonly z.core.$ZodIssue[], job?: string): PropertyKey[][] {
  return issues.flatMap((issue) => {
    const path = issue.path.filter((key) => typeof key !== 'number');
    // Only these settings come from the job. The GitHub App and its target still belong to the agent.
    if (job !== undefined && path[0] === 'bash' && (path[1] === 'env' || path[1] === 'allow_hosts' || path[1] === 'max_steps')) {
      path.unshift('jobs', job);
    }
    return issue.code === 'unrecognized_keys' ? issue.keys.map((key) => [...path, key]) : [path];
  });
}

export function checkConfig(path: string) {
  try {
    const parsed = checkSchema.safeParse(readJson(path));
    if (parsed.success) return { ok: true };
    const error = new FixedError('invalid_config', undefined, configFields(parsed.error.issues));
    return { ok: false, error: error.message, fields: error.fields };
  } catch {
    return { ok: false, error: 'invalid_config', fields: [] };
  }
}

export function loadConfig(path: string): Config {
  const parsed = schema.safeParse(readJson(path));
  if (!parsed.success) throw new FixedError('invalid_config', undefined, configFields(parsed.error.issues));
  return parsed.data;
}

// The config a job runs with: its own sandbox additions merged into the agent's, then every rule checked again, so a
// job's credential is held to the same bounds as the agent's own.
export function forJob(config: Config, name: string): Config {
  const extra = config.jobs?.[name]?.bash;
  if (!extra || !config.bash) return config;
  const merged = schema.safeParse({ ...config, bash: { ...config.bash,
    allow_hosts: [...new Set([...config.bash.allow_hosts, ...extra.allow_hosts])],
    env: { ...config.bash.env, ...extra.env },
    max_steps: extra.max_steps ?? config.bash.max_steps } });
  if (!merged.success) throw new FixedError('invalid_config', undefined, configFields(merged.error.issues, name));
  return merged.data;
}

export function pinnedFile(path: string, sha256: string, code: Code = 'role_pin_mismatch'): string {
  const bytes = readFileSync(path);
  const contents = bytes.toString('utf8');
  if (!contents.trim() || createHash('sha256').update(bytes).digest('hex') !== sha256) {
    throw new FixedError(code);
  }
  return contents;
}

export function loadRole(config: Config): string {
  const role = pinnedFile(config.context_path, config.context_sha256);
  const { policy_context_path: path, policy_context_sha256: sha256 } = config;
  return path && sha256 ? pinnedFile(path, sha256) + '\n\n' + role : role;
}

// NAME_FILE (the Docker/Compose secrets convention) names a file, such as one on a tmpfs, so the
// value need not sit in the process environment or the container's runtime config.
// A router base URL without trailing slashes, so a path joined to it has exactly one slash.
export function routerBase(url: string): string {
  return url.replace(/\/+$/, '');
}

// Every router URL this program calls: the base URL and a path such as `/models`.
export function routerUrl(config: Config, path = ''): string {
  return routerBase(config.router.base_url) + path;
}

export const kept = (statePath?: string): statePath is string => statePath !== undefined && statePath !== ':memory:';

// Where Codex keeps and renews its own sign-in: one folder per agent, beside its database. An agent that keeps
// nothing uses the folder of whoever runs it, as Codex itself would.
export const codexFolder = (statePath?: string): string =>
  kept(statePath) ? join(dirname(statePath), 'codex') : process.env.CODEX_HOME || join(homedir(), '.codex');

export function secret(name: string): string {
  const file = process.env[`${name}_FILE`];
  let value: string | undefined;
  try {
    value = (file ? readFileSync(file, 'utf8') : process.env[name])?.trim();
  } catch {
    value = undefined;
  }
  if (!value) throw new FixedError('missing_credential');
  return value;
}

function slackNames(config: Config) {
  const parsed = slack.safeParse(config.slack);
  if (!parsed.success) throw new FixedError('invalid_slack_config');
  return parsed.data;
}

export function slackTokens(config: Config) {
  const names = slackNames(config);
  return { token: secret(names.bot_token_env), appToken: secret(names.app_token_env) };
}

// The job command calls the Web API only, so it needs no app-level token.
export function slackBotToken(config: Config): string {
  return secret(slackNames(config).bot_token_env);
}

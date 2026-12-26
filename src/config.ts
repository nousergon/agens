import { createHash } from 'node:crypto';
import { accessSync, constants, readFileSync, realpathSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { FixedError } from './errors.js';
import type { Code } from './errors.js';

const nonempty = z.string().trim().min(1);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const envName = z.string().regex(/^[A-Z_][A-Z0-9_]*$/);
const id = z.string().regex(/^[A-Z0-9]+$/);
function compiles(pattern: string): boolean {
  try {
    new RegExp(pattern);
    return true;
  } catch {
    return false;
  }
}
const text = (max: number) => z.string().max(max).regex(/\S/);
// A local or HTTPS endpoint, with no credentials, query or fragment in the URL.
const endpoint = z.url({ protocol: /^https?$/ }).refine((value) => {
  const url = new URL(value);
  const safeTransport = url.protocol === 'https:' || ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
  return safeTransport && !url.username && !url.password && !url.search && !url.hash;
});
// A hostname the sandbox's proxy may reach, optionally a `*.` wildcard: no scheme, port or path.
const host = z.string().regex(/^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/);
const absolute = z.string().startsWith('/');
// The real path, or the resolved one while it does not exist yet, so a symlink cannot hide nesting.
function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}
// Neither path lies inside the other.
const apart = (a: string, b: string) => outside(a, b) && outside(b, a);

// Consolidation cleans the clone of untracked files, which would delete an inbox inside it.
export function outside(path: string, root: string): boolean {
  const rel = relative(real(root), real(path));
  return rel === '..' || rel.startsWith(`..${sep}`);
}
const jobName = z.string().regex(/^[a-z][a-z0-9-]*$/);
// owner/name, never '.' or '..' as the name, so a repo can never step outside its API path.
const login = z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\[bot\])?$/);
export const repoName = z.string().regex(/^[A-Za-z0-9-]+\/(?!\.\.?$)[A-Za-z0-9_.-]+$/);
const slack = z.object({ bot_token_env: envName, app_token_env: envName });
// What a rule across fields is about. A refine's `path` is one place only, so the places are listed here.
const about = (...fields: string[]) => ({ params: { fields } });
const schema = z.object({
  workspace: id,
  app: id,
  bot_user: id,
  users: z.tuple([id], id),
  channels: z.array(id),
  context_path: nonempty,
  context_sha256: digest,
  policy_context_path: nonempty.optional(),
  policy_context_sha256: digest.optional(),
  state_path: nonempty,
  health_path: nonempty.optional(),
  router: z.strictObject({
    base_url: endpoint,
    key_env: envName,
    models: z.tuple([nonempty], nonempty),
  }),
  // hide: patterns, each matched against a whole model id, that keep router models off the picker.
  model_picker: z.strictObject({ choosers: z.tuple([id], id), hide: z.array(nonempty.refine(compiles)).default([]) })
    .optional(),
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
  // Scheduled posts. An operator's timer runs the job command; each prompt is pinned like the role.
  // A job may add hosts and credentials to the sandbox and raise its own step and time limits; the live agent never
  // gets them, because only `forJob` merges them in.
  jobs: z.record(jobName, z.strictObject({ channel: id, prompt_path: nonempty, prompt_sha256: digest,
    timeout_s: z.int().min(10).max(3600).default(120),
    bash: z.strictObject({ allow_hosts: z.array(host).default([]), env: z.record(envName, envName).default({}),
      max_steps: z.int().min(1).max(50).optional() }).optional() })).optional(),
  // Writes outside Slack. Only `agens act` reads github_token_file; a process that calls the model
  // refuses to start while it can read that file.
  approvals: z.strictObject({
    approvers: z.tuple([id], id),
    repos: z.tuple([repoName], repoName),
    outbox_path: nonempty,
    expire_minutes: z.int().min(1).max(10_080),
    // Without it, only lead starts can be proposed: no GitHub write is ever approved.
    github_token_file: nonempty.optional(),
    github_api_url: endpoint.default('https://api.github.com'),
    // Off unless enabled: PR comments to these track inboxes run without a tap, up to max_per_hour.
    unattended: z.strictObject({
      enabled: z.boolean(),
      inboxes: z.array(z.strictObject({ repo: repoName, number: z.int().min(1) })),
      max_per_hour: z.int().min(1).max(1000).default(30),
      // The header's first word and last clause, around the proposal id and hash.
      tag: z.string().regex(/^[a-z][a-z0-9-]*$/).default('agent-instruction'),
      attribution: text(200).default("the agent's own words, not a person's approval"),
    }).optional(),
  }).optional(),
  // The shared teammates wiki. This teammate's inbox is inbox_path/author; consolidation's prompt is pinned like a job's.
  // secret_scan_config is the gitleaks rules file every consolidation scans its staged pages with before it pushes.
  // notes_bytes caps the teammates' notes added to each request, newest first.
  wiki: z.strictObject({ repo_path: nonempty, inbox_path: nonempty, prompt_path: nonempty, prompt_sha256: digest,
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
      z.strictObject({ runner: z.literal('api'), repo: repoName, number: z.int().min(1) }),
    ])).min(1).max(50),
    // For `api` tracks: the lead's pinned brief, its run deadline, and the folder its starts and results are written
    // to for the host, which starts each run and pushes its branch through the operator's bot.
    // `model` is the one model every run uses, whatever the teammate's own pick; `max_steps` is the run's tool-call
    // limit in place of `bash.max_steps`.
    run: z.strictObject({ brief_path: nonempty, brief_sha256: digest, timeout_s: z.int().min(60).max(3600).default(2700),
      out_path: absolute, workdir: absolute, model: nonempty, max_steps: z.int().min(1).max(50).default(50) }).optional(),
    authors: z.tuple([login], login),
    silent_minutes: z.int().min(10).max(2880).default(240),
    // Live runs across all tracks: a backstop against runaway spend, raised once measured runs show headroom.
    max_live: z.int().min(1).max(10).default(1),
  }).refine(({ tracks }) => new Set(tracks.map(({ repo, number }) => `${repo}#${number}`)).size === tracks.length)
    .refine(({ tracks, run }) => !!run || tracks.every((track) => track.runner === 'routine'))
    .optional(),
  slack: z.unknown().optional(),
  // How long one Slack request may run before it stops with a plain notice. The backstop on a stuck request; the
  // step limit and the router's budget bound its cost.
  reply_deadline_s: z.int().min(60).max(1800).optional(),
}).refine((config) =>
  (config.policy_context_path === undefined) === (config.policy_context_sha256 === undefined),
about('policy_context_path', 'policy_context_sha256')
// A lead reads its track's comments with the App's token, so the App must grant issues read.
).refine(({ leads, bash }) => !leads || bash?.github_app?.permissions.issues === 'read',
  about('leads', 'bash.github_app.permissions.issues'))
// A start is proposed like any other write, so each track's repository must be one the approvals allow.
  .refine(({ leads, approvals }) => !leads || !approvals || leads.tracks.every(({ repo }) => approvals.repos.includes(repo)),
  about('leads.tracks', 'approvals.repos'))
  .refine(({ model_picker: picker, users }) => !picker || picker.choosers.every((user) => users.includes(user)),
    about('model_picker.choosers', 'users'))
// The health beat is what keeps the picker's router list fresh, so a picker needs it.
  .refine(({ model_picker: picker, health_path: health }) => !picker || health !== undefined,
    about('model_picker', 'health_path'))
// The router key, the Slack tokens and the GitHub App's credentials never enter the sandbox, whatever name they are given there.
  .refine(({ bash, router, slack: tokens }) => !bash || !Object.values(bash.env).some((from) =>
    [router.key_env, ...Object.values(slack.partial().safeParse(tokens).data ?? {}), bash.github_app?.app_id_env,
      bash.github_app?.private_key_env].includes(from)), about('bash.env', 'router.key_env', 'slack',
    'bash.github_app.app_id_env', 'bash.github_app.private_key_env'))
// The minted token is the only value its name carries into the sandbox, and no entry replaces the variables the
// sandbox sets itself.
  .refine(({ bash }) => !bash?.github_app || !(bash.github_app.target in bash.env),
    about('bash.github_app.target', 'bash.env'))
  .refine(({ bash }) => !bash || ![...Object.keys(bash.env), bash.github_app?.target].some((name) =>
    ['PATH', 'HOME', 'LANG'].includes(name ?? '')), about('bash.env', 'bash.github_app.target'))
  .superRefine(({ jobs, channels, bash }, context) => {
    for (const [name, job] of Object.entries(jobs ?? {})) {
      if (!channels.includes(job.channel)) {
        context.addIssue({ code: 'custom', ...about(`jobs.${name}.channel`, 'channels') });
      }
      if (job.bash && !bash) context.addIssue({ code: 'custom', ...about(`jobs.${name}.bash`, 'bash') });
    }
  })
  .refine(({ approvals, users }) => !approvals || approvals.approvers.every((user) => users.includes(user)),
    about('approvals.approvers', 'users'))
// Disjoint both ways: every author inbox is under the inbox root, so none can resolve into the clone,
// where cleaning it would delete the notes.
  .refine(({ wiki }) => !wiki || (outside(wiki.inbox_path, wiki.repo_path) && outside(wiki.repo_path, wiki.inbox_path)),
    about('wiki.inbox_path', 'wiki.repo_path'))
// A lead run's sandbox folder and the folder the host reads its results from lie outside the teammate's sandbox
// folder and each other, so no request of the teammate's can change a lead's clone or what the host pushes.
  .refine(({ leads, bash }) => !leads?.run || !bash || (apart(leads.run.workdir, bash.workdir)
    && apart(leads.run.out_path, bash.workdir) && apart(leads.run.out_path, leads.run.workdir)),
  about('leads.run.workdir', 'leads.run.out_path', 'bash.workdir'))
// The sandbox writes only its workdir, so keeping the two apart means no command can change any teammate's note.
  .refine(({ wiki, bash }) => !wiki || !bash
    || (outside(wiki.inbox_path, bash.workdir) && outside(bash.workdir, wiki.inbox_path)),
  about('wiki.inbox_path', 'bash.workdir'));

export type Config = z.infer<typeof schema>;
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

// A key is named only if it looks like one, so a value pasted into a key's place never reaches a log line.
const named = (key: PropertyKey) => /^[A-Za-z0-9_.-]{1,64}$/.test(String(key)) ? String(key) : 'other';

// The places one issue is about: each unknown key, each field of a rule across fields, or else its own path.
function places(issue: z.core.$ZodIssue): PropertyKey[][] {
  if (issue.code === 'unrecognized_keys') return issue.keys.map((key) => [...issue.path, key]);
  const fields = issue.code === 'custom' ? issue.params?.fields as string[] | undefined : undefined;
  return fields?.map((field) => field.split('.')) ?? [issue.path];
}

// `invalid_config` with the place of each problem, at most ten, without repeats.
function invalidConfig(error: z.ZodError): FixedError {
  const fields = error.issues.flatMap(places).map((parts) => parts.map(named).join('.')).filter(Boolean);
  return new FixedError('invalid_config', undefined, [...new Set(fields)].slice(0, 10));
}

export function loadConfig(path: string): Config {
  const parsed = schema.safeParse(readJson(path));
  if (!parsed.success) throw invalidConfig(parsed.error);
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
  if (!merged.success) throw invalidConfig(merged.error);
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

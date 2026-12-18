import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { z } from 'zod';

const nonempty = z.string().trim().min(1);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const envName = z.string().regex(/^[A-Z_][A-Z0-9_]*$/);
const id = z.string().regex(/^[A-Z0-9]+$/);
// A GitHub owner is ASCII letters, digits and hyphens; a repository segment is never `.` or
// `..`, which a browser would resolve away from the configured repository path.
const REPO_NAME = /^[A-Za-z0-9-]+\/(?!\.{1,2}$)[A-Za-z0-9_.-]+$/;
/** The one `owner/repo` check: config validation and the issue ask both call it. */
export const isRepoName = (value: string): boolean => REPO_NAME.test(value);
const repo = z.string().refine(isRepoName);
const slack = z.object({ bot_token_env: envName, app_token_env: envName });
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
  router: z.strictObject({
    base_url: z.url({ protocol: /^https?$/ }).refine((value) => {
      const url = new URL(value);
      const safeTransport = url.protocol === 'https:' || ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname);
      return safeTransport && !url.username && !url.password && !url.search && !url.hash;
    }),
    key_env: envName,
    models: z.tuple([nonempty], nonempty),
  }),
  slack: z.unknown().optional(),
  issue_links: z.tuple([repo], repo).optional(),
}).refine((config) =>
  (config.policy_context_path === undefined) === (config.policy_context_sha256 === undefined),
);

export type Config = z.infer<typeof schema>;

export function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8'));
}

export function loadConfig(path: string): Config {
  const parsed = schema.safeParse(readJson(path));
  if (!parsed.success) throw new Error('invalid_config');
  return parsed.data;
}

function pinnedFile(path: string, sha256: string): string {
  const bytes = readFileSync(path);
  const contents = bytes.toString('utf8');
  if (!contents.trim() || createHash('sha256').update(bytes).digest('hex') !== sha256) {
    throw new Error('role_pin_mismatch');
  }
  return contents;
}

export function loadRole(config: Config): string {
  const role = pinnedFile(config.context_path, config.context_sha256);
  const { policy_context_path: path, policy_context_sha256: sha256 } = config;
  return path && sha256 ? pinnedFile(path, sha256) + '\n\n' + role : role;
}

export function secret(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error('missing_credential');
  return value;
}

export function slackTokens(config: Config) {
  const parsed = slack.safeParse(config.slack);
  if (!parsed.success) throw new Error('invalid_slack_config');
  return { token: secret(parsed.data.bot_token_env), appToken: secret(parsed.data.app_token_env) };
}

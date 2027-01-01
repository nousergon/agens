import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { FixedError } from './errors.js';
import type { GitHubAction, Proposals, WriteAction } from './proposal.js';

// The same fields and limits apply to a lead plan and to a single approved write.
const text = (max: number) => z.string().max(max).regex(/\S/);
const labels = z.array(text(50)).max(10);
const body = z.string().max(60_000);
const number = z.int().min(1);
export const createIssue = { title: text(256), body, labels };
export const editIssue = { number, body: body.optional(), labels_add: labels.optional(), labels_remove: labels.optional() };
export const milestone = text(100);
export const comment = { number, body: body.regex(/\S/) };

export function targetType(action: GitHubAction) {
  return action.kind === 'github_pr_comment' ? 'pull_request' : 'issue';
}

// Publish a complete file without replacing an existing request. Only the host has the credential
// to check the target type. Attribution travels separately from the approved plan's bounded body.
function githubWrite(proposal: string, action: GitHubAction, attribution?: string) {
  const { kind, repo, ...fields } = action;
  const item = kind === 'github_issue_create' ? { kind: 'create_issue', labels: [], ...fields }
    : { kind: kind === 'github_issue_edit' ? 'edit_issue' : 'comment', ...fields };
  return { proposal, repo, target: targetType(action), action: item, attribution };
}

export function publishWrite(store: Proposals, dir: string, proposal: string, action: WriteAction, attribution?: string) {
  const unit = action.kind === 'unit_start';
  const file = unit ? { proposal, unit: action.unit } : githubWrite(proposal, action, attribution);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temp = join(dir, '.' + randomUUID());
  try {
    writeFileSync(temp, JSON.stringify(file) + '\n', { flag: 'wx', mode: 0o600, flush: true });
    store.handoff(proposal, dir, temp, () => {
      const path = join(dir, `${unit ? 'unit' : 'write'}-${proposal}.json`);
      if (lstatSync(path, { throwIfNoEntry: false })) throw new FixedError('write_conflict');
      renameSync(temp, path);
    });
  } finally {
    rmSync(temp, { force: true });
  }
}

const writeUrl = z.string().max(1800).regex(/^https:\/\/[^\s<>|@?#\\]+(?:#issuecomment-[1-9]\d*)?$/).pipe(z.url());
const WriteOutcome = z.discriminatedUnion('outcome', [
  z.strictObject({ proposal: z.string(), outcome: z.literal('done'), url: writeUrl }),
  z.strictObject({ proposal: z.string(), outcome: z.literal('failed'),
    reason: z.enum(['target_not_found', 'target_type_mismatch', 'github_refused', 'write_refused']),
    detail: z.string().regex(/^[A-Za-z0-9_.:-]{1,64}$/).optional() }),
]);

const UnitOutcome = z.discriminatedUnion('outcome', [
  z.strictObject({ proposal: z.string(), outcome: z.literal('done'), state: z.enum(['finished', 'running']) }),
  z.strictObject({ proposal: z.string(), outcome: z.literal('failed'),
    reason: z.enum(['unit_not_allowed', 'unit_failed', 'unit_unread']) }),
]);

export function writeOutcome(dir: string, proposal: string, kind: string) {
  const raw = readOutcome(dir, proposal);
  if (raw === undefined) return;
  const parsed = (kind === 'unit_start' ? UnitOutcome : WriteOutcome).parse(JSON.parse(raw));
  if (parsed.proposal !== proposal) throw new FixedError('lead_outcome_refused');
  return parsed;
}

// The host's outcome may carry its run's plan (krepis lead_run: MAX_OUTCOME, about 575 KiB).
const OUTCOME_MAX_BYTES = 1 << 20;

export function readOutcome(outPath: string, id: string): string | undefined {
  const path = join(outPath, `outcome-${id}.json`);
  let fd: number | undefined;
  try {
    // A link or anything but a small regular file is never read: the checks and the read use one open descriptor.
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const seen = fstatSync(fd);
    if (!seen.isFile() || seen.size > OUTCOME_MAX_BYTES) throw new FixedError('lead_outcome_refused');
    const buffer = Buffer.alloc(OUTCOME_MAX_BYTES + 1);
    const size = readSync(fd, buffer, 0, buffer.length, 0);
    if (size > OUTCOME_MAX_BYTES) throw new FixedError('lead_outcome_refused');
    return buffer.subarray(0, size).toString('utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

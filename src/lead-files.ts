import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { FixedError } from './errors.js';

const text = (max: number) => z.string().max(max).regex(/\S/);
const body = z.string().max(60_000);
const labels = z.array(text(50)).max(10);
export const issueNumber = z.int().min(1);
export const createIssue = { title: text(256), body, labels };
export const editIssue = { number: issueNumber, body: body.optional(), labels_add: labels.optional(), labels_remove: labels.optional() };
export const issueComment = { number: issueNumber, body: body.regex(/\S/) };

// The host can include its applied plan in the outcome (krepis lead_run: MAX_OUTCOME, about 575 KiB).
const OUTCOME_MAX_BYTES = 1 << 20;
const reason = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);
const writeUrl = z.string().max(4096).regex(/^https:\/\/[^\s<>|&]+$/).pipe(z.url()).refine((value) => {
  const url = new URL(value);
  return !url.username && !url.password && !url.search && !url.hash;
});
const WriteOutcome = z.discriminatedUnion('outcome', [
  z.strictObject({ write: z.string(), outcome: z.literal('done'), url: writeUrl.nullish() }),
  z.strictObject({ write: z.string(), outcome: z.literal('failed'), reason }),
]);
const OutcomeFile = z.union([
  z.object({ fire: z.string(), outcome: z.literal('applied') }),
  z.object({ fire: z.string(), outcome: z.literal('planned') }),
  z.object({ fire: z.string(), outcome: z.literal('opened'), url: z.string().refine((url) => Buffer.byteLength(url) <= 4096).pipe(z.url()).nullish() }),
  z.object({ fire: z.string(), outcome: z.literal('failed'), reason }),
]);

// Read one bounded regular file, never a link or a device. Only absence is a normal wait.
export function readOutcome(outPath: string, fire: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(join(outPath, `outcome-${fire}.json`), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const seen = fstatSync(fd);
    if (!seen.isFile() || seen.size > OUTCOME_MAX_BYTES) throw new FixedError('lead_outcome_refused');
    const buffer = Buffer.alloc(OUTCOME_MAX_BYTES + 1);
    const size = readSync(fd, buffer, 0, buffer.length, 0);
    if (size > OUTCOME_MAX_BYTES) throw new FixedError('lead_outcome_refused');
    return buffer.subarray(0, size).toString('utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function parse<T>(schema: z.ZodType<T>, text: string): T | undefined {
  try {
    const parsed = schema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

export function parseOutcome(text: string, fire: string) {
  const outcome = parse(OutcomeFile, text);
  return outcome?.fire === fire ? outcome : undefined;
}

export function parseWriteOutcome(text: string, write: string) {
  const outcome = parse(WriteOutcome, text);
  return outcome?.write === write ? outcome : undefined;
}

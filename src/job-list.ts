import process from 'node:process';
import { parseArgs } from 'node:util';
import { loadConfig } from './config.js';
import { FixedError } from './errors.js';
import { commands } from './help.js';
import { stored } from './lead-list.js';

// A Slack thread is named by the time of its first message, in seconds with six more digits.
function sentAt(thread: string): string | null {
  const time = /^([1-9]\d{8,10}\.\d{3})\d{3}$/.exec(thread)?.[1];
  return time ? new Date(Number(time.replace('.', ''))).toISOString() : null;
}

// `agens job list --config PATH`: what the jobs posted, the newest first. A run that posted nothing has an empty thread.
export function jobList(args: string[]): void {
  const { values } = parseArgs({ args, options: commands['job list'].flags });
  if (typeof values.config !== 'string') throw new FixedError('missing_argument');
  const rows = stored<{ event_id: string; thread: string; text: string | null }>(loadConfig(values.config).state_path, 'job_posts', () =>
    `SELECT event_id, thread, reply AS text FROM job_posts JOIN events USING (event_id)
      WHERE thread != '' ORDER BY job_posts.rowid DESC LIMIT 200`);
  for (const { event_id, thread, text } of rows) {
    const [, job = null, run_id = null] = /^job:([^:]+):(.+)$/s.exec(event_id) ?? [];
    process.stdout.write(JSON.stringify({ event_id, job, run_id, returned: !!run_id?.startsWith('return-'), sent_at: sentAt(thread), text }) + '\n');
  }
  process.stdout.write(JSON.stringify({ event: 'job_list', posts: rows.length }) + '\n');
}

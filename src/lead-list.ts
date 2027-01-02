import { existsSync } from 'node:fs';
import process from 'node:process';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';
import { loadConfig } from './config.js';
import { FixedError } from './errors.js';
import { commands } from './help.js';

type Row = { fire_id: string; track: string; status: string; fired_at: number; ended_at: number | null;
  error: string | null; outcome: string | null; proposal: string | null };

const iso = (at: number | null) => at === null ? null : new Date(at).toISOString();

// Reads rows of the state database, read-only and without a lease. Without the file or the table there are none.
// `query` gets the table's columns, because an older release may have left some out.
export function stored<Row>(path: string, table: string, query: (columns: Set<string>) => string): Row[] {
  if (!existsSync(path)) return [];
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    const columns = new Set((db.prepare('SELECT name FROM pragma_table_info(?)').all(table) as { name: string }[])
      .map((column) => column.name));
    return columns.size ? db.prepare(query(columns)).all() as unknown as Row[] : [];
  } finally {
    db.close();
  }
}

// The host can supply any URL. Keep only the pull request link, without credentials, query or fragment.
function listedOutcome(row: Row, githubOrigin: string): string | null {
  if (row.outcome === null || row.outcome === 'applied' || row.outcome === 'planned') return row.outcome;
  const url = URL.parse(row.outcome);
  if (!url || (url.origin !== 'https://github.com' && url.origin !== githubOrigin)) return 'opened';
  const repo = row.track.split('#')[0];
  const pull = /^(.*)\/pull\/\d+$/.exec(url.pathname);
  if (!pull || (pull[1] !== '' && pull[1] !== `/${repo}`)) return 'opened';
  return url.origin + url.pathname;
}

// `agens lead list --config PATH`: the newest fires from the state database, read-only and without a lease.
// Prints only the listing fields and a final count line, never a token, proposal content or Slack id.
export async function leadList(args: string[]): Promise<boolean> {
  const { values } = parseArgs({ args, options: commands['lead list'].flags });
  if (typeof values.config !== 'string') throw new FixedError('missing_argument');
  const config = loadConfig(values.config);
  const githubOrigin = new URL(config.approvals?.github_api_url ?? 'https://github.com').origin;
  const rows = stored<Row>(config.state_path, 'lead_fires', (columns) => {
    const optional = (name: string) => columns.has(name) ? name : `NULL AS ${name}`;
    return `SELECT fire_id, track, status, fired_at, ended_at, error, ${optional('outcome')}, ${optional('proposal')}
      FROM lead_fires ORDER BY fired_at DESC, rowid DESC LIMIT 50`;
  });
  for (const row of rows) {
    process.stdout.write(JSON.stringify({ fire_id: row.fire_id, track: row.track, status: row.status,
      fired_at: iso(row.fired_at), ended_at: iso(row.ended_at), error: row.error, outcome: listedOutcome(row, githubOrigin),
      proposal: row.proposal }) + '\n');
  }
  process.stdout.write(JSON.stringify({ event: 'lead_list', fires: rows.length }) + '\n');
  return true;
}

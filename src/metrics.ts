import { tool } from 'ai';
import type { ToolSet } from 'ai';
import { Client, DatabaseError } from 'pg';
import type { CustomTypesConfig } from 'pg';
import Cursor from 'pg-cursor';
import { z } from 'zod';
import { secret } from './config.js';
import type { Config } from './config.js';
import { failure } from './errors.js';
import { log } from './runtime.js';

type Settings = NonNullable<Config['metrics']>;

// Kept of one answer; the rest is never fetched, or dropped, and the answer is marked truncated.
const MAX_ROWS = 1000;
const BATCH = 50;
const OUTPUT_CAP = 16 * 1024;
// A message quotes the value it is about, which can be the whole query.
const ERROR_CAP = 1000;
// Read from the database before a call ends, since one value alone can be hundreds of megabytes.
const READ_CAP = 4 * 1024 * 1024;
const CONNECT_MS = 15_000;
// Each value as Postgres prints it: no rounded numbers, no dates moved to this process's time zone.
const AS_TEXT = { getTypeParser: () => (value: unknown) => value } as unknown as CustomTypesConfig;
const LOOPBACK = ['127.0.0.1', '[::1]', 'localhost'];

class TooLarge extends Error {}

type Answer = { columns: string[]; rows: (string | null)[][]; truncated: boolean };

// The URL's own TLS parameters are not used: every connection off this host is encrypted and its certificate checked.
function connection(url: URL) {
  return { host: url.hostname.replace(/^\[|\]$/g, ''), port: Number(url.port || 5432), database: decodeURIComponent(url.pathname.slice(1)),
    user: decodeURIComponent(url.username), password: decodeURIComponent(url.password),
    ssl: !LOOPBACK.includes(url.hostname), application_name: 'agens', connectionTimeoutMillis: CONNECT_MS };
}

async function query(client: Client, sql: string, timeout_s: number): Promise<Answer> {
  // Set in the transaction, not at connect, because a connection pooler refuses unknown startup parameters. The second one
  // makes the database notice within a second that this side has gone, and drop the query.
  await client.query(`BEGIN READ ONLY; SET LOCAL statement_timeout = ${timeout_s * 1000}; SET LOCAL client_connection_check_interval = 1000`);
  // As a subquery the statement can only be a query: a COPY, which the cursor cannot take, or a command is a syntax error.
  // The extended protocol takes one statement, and the cursor holds one batch of rows at a time.
  const wrapped = `SELECT * FROM (${sql.replace(/[;\s]+$/, '')}\n) AS answer`;
  const cursor = client.query(new Cursor<(string | null)[]>(wrapped, [], { rowMode: 'array', types: AS_TEXT }));
  const read = () => new Promise<{ found: (string | null)[][]; names: string[] }>((done, fail) => {
    cursor.read(BATCH, (error, found, result) => {
      if (error) fail(error);
      else done({ found, names: result.fields.map(({ name }) => name) });
    });
  });
  const rows: (string | null)[][] = [];
  let size = 0;
  for (;;) {
    const { found, names } = await read();
    // The whole answer as the model gets it, with its braces and keys.
    if (rows.length === 0) size = Buffer.byteLength(JSON.stringify({ columns: names, rows, truncated: false }));
    if (size > OUTPUT_CAP) throw new TooLarge();
    for (const row of found) {
      size += Buffer.byteLength(JSON.stringify(row)) + 1;
      if (size > OUTPUT_CAP || rows.length === MAX_ROWS) return { columns: names, rows, truncated: true };
      rows.push(row);
    }
    if (found.length < BATCH) return { columns: names, rows, truncated: false };
  }
}

// The model's one way to read metrics: a query runs in this process, so the sandbox holds neither the login nor a way
// to the database. What it may read is the login's own grants; the rest here bounds one call. The connection closes with the
// call, so a database that sleeps when idle can. The log line never carries the query, a row or Postgres's message.
export function metricsTool(settings: Settings, event_id?: string): ToolSet {
  return {
    metrics: tool({
      description: 'Run one read-only SQL query (SELECT, WITH or VALUES) on the metrics database (PostgreSQL) and get {columns, rows, truncated}, '
        + `each value as text. At most ${MAX_ROWS} rows and ${OUTPUT_CAP} bytes come back, so aggregate and filter in SQL. `
        + 'information_schema.columns lists what you may read. {error} says what went wrong; after metrics_unreachable or '
        + 'no answer in time, the value is unknown.',
      inputSchema: z.object({ sql: z.string().min(1) }),
      execute: async ({ sql }, { abortSignal }) => {
        const started = performance.now();
        const line = (outcome: string, answer?: Answer) => ({ event: 'tool_call', event_id, tool: 'metrics',
          rows: answer?.rows.length ?? null, ms: Math.round(performance.now() - started),
          truncated: answer?.truncated ?? false, outcome });
        let client: Client | undefined;
        let connected = false;
        let too_large = false;
        // One clock for the whole call, from connecting to the last batch. The race is needed because a client that is
        // ended while it connects never settles its connect.
        const clock = AbortSignal.timeout(settings.timeout_s * 1000);
        const signal = abortSignal ? AbortSignal.any([abortSignal, clock]) : clock;
        const stopped = new Promise<never>((_, fail) => signal.addEventListener('abort',
          () => fail(signal.reason as Error), { once: true }));
        stopped.catch(() => {}); // the clock may fire after the call has ended
        try {
          signal.throwIfAborted(); // an abort that came first fires no event
          client = new Client(connection(new URL(secret(settings.url_env))));
          client.on('error', () => {}); // a lost connection also fails the call that is waiting on it
          await Promise.race([client.connect(), stopped]);
          connected = true;
          const { stream } = client.connection;
          let received = 0;
          stream.on('data', (chunk: Buffer) => {
            received += chunk.length;
            if (received > READ_CAP) { too_large = true; stream.destroy(); }
          });
          const answer = await Promise.race([query(client, sql, settings.timeout_s), stopped]);
          log.info(line('ok', answer));
          return answer;
        } catch (error) {
          abortSignal?.throwIfAborted();
          if (clock.aborted) {
            log.warn(line('timed_out'));
            return { error: `no answer within ${settings.timeout_s} s` };
          }
          if (too_large || error instanceof TooLarge) {
            log.info(line('failed'));
            return { error: 'the answer is too large: select fewer or shorter columns' };
          }
          // Postgres refused this query, not the login or the connection (FATAL): its message is the model's to act on.
          if (connected && error instanceof DatabaseError && error.severity === 'ERROR') {
            log.info(line('failed'));
            return { error: error.message.slice(0, ERROR_CAP), code: error.code };
          }
          log.warn({ ...line('error'), ...failure(error) });
          return { error: 'metrics_unreachable' };
        } finally {
          void client?.end().catch(() => {});
        }
      },
    }),
  };
}

import { tool } from 'ai';
import type { ToolSet } from 'ai';
import { Client, DatabaseError } from 'pg';
import type { CustomTypesConfig, QueryResult } from 'pg';
import Cursor from 'pg-cursor';
import { z } from 'zod';
import { LOOPBACK, secret } from './config.js';
import type { Config } from './config.js';
import { failure, FixedError } from './errors.js';
import type { Fail } from './bash.js';
import { log } from './runtime.js';

type Settings = NonNullable<Config['metrics']>;

// Kept of one answer; the rest is never fetched, or dropped, and the answer is marked truncated.
const MAX_ROWS = 1000;
const OUTPUT_CAP = 16 * 1024;
// Of the query, from the place where Postgres stopped reading it.
const NEAR = 80;
// Read from the database before a call ends, since one value alone can be hundreds of megabytes.
const READ_CAP = 4 * 1024 * 1024;
const CONNECT_MS = 15_000;
const STOP_MS = 10_000;
// For a stopped process to go.
const GONE_MS = 200;
// Each value as Postgres prints it: no rounded numbers, no dates moved to this process's time zone.
const AS_TEXT = { getTypeParser: () => (value: unknown) => value } as unknown as CustomTypesConfig;
const WRAP = ['SELECT * FROM (', '\n) AS answer'] as const;

class TooLarge extends Error {}

// The database process of one connection.
type Backend = { pid: number; since: string };
// One call runs at a time in this process, until its query is over or stopped, so queries that a model asks at once never
// pass the login's connection limit.
let ahead: Promise<unknown> = Promise.resolve();

type Answer = { columns: string[]; rows: (string | null)[][]; truncated: boolean };

function aborted(signal: AbortSignal): Promise<never> {
  const promise = new Promise<never>((_, fail) => {
    if (signal.aborted) fail(signal.reason as Error);
    signal.addEventListener('abort', () => fail(signal.reason as Error), { once: true });
  });
  promise.catch(() => {}); // it may come after the call has ended
  return promise;
}

// The URL's own TLS parameters are not used: every connection off this host is encrypted and its certificate checked.
function connection(url: URL) {
  // The client would fill a missing part from this process's own environment.
  if (!url.hostname || !url.username || !url.password || url.pathname.length < 2) throw new FixedError('missing_credential');
  return { host: url.hostname.replace(/^\[|\]$/g, ''), port: Number(url.port || 5432), database: decodeURIComponent(url.pathname.slice(1)),
    user: decodeURIComponent(url.username), password: decodeURIComponent(url.password),
    ssl: LOOPBACK.includes(url.hostname) ? false : { rejectUnauthorized: true }, application_name: 'agens', connectionTimeoutMillis: CONNECT_MS };
}

function connected(url_env: string, limits = {}) {
  const client = new Client({ ...connection(new URL(secret(url_env))), ...limits });
  client.on('error', () => {}); // a lost connection also fails the call that is waiting on it
  return client;
}

// The transaction and the time limit are set here, not at connect, because a connection pooler refuses unknown startup
// parameters. A login set to act as another role could not see the start time of its own process.
async function begin(client: Client, timeout_s: number) {
  await client.connect();
  const results = await client.query(`BEGIN READ ONLY; SET LOCAL ROLE NONE; SET LOCAL statement_timeout = ${timeout_s * 1000};
    SELECT pid, extract(epoch FROM backend_start)::text AS since FROM pg_stat_get_activity(pg_backend_pid())`) as unknown as QueryResult<Backend>[];
  return results.at(-1)!.rows[0]!;
}

// The connection that ends a query on time. Its login may signal the reading login's processes and not the other way
// round, so a query cannot end it; both are checked before a query runs. The database's own time limit is only for a
// process that died during a query and so never stopped it, and a query can switch that limit off: so each call first
// stops what the reading login still runs from a call that must be over. What cannot be stopped is reported on each call:
// as left running, or as unreachable when it also holds every lock there is, for then the server lets nobody in.
// The statements use functions, not the views on them, which need locks on several catalogs.
async function watch(stopper: Client, reader: string, timeout_s: number, left: (count: number) => void, event_id?: string) {
  await stopper.connect();
  const { rows: [role] } = await stopper.query<{ oid: number; one_way: boolean }>(
    `SELECT oid::oid, pg_has_role(oid, 'USAGE') AND NOT pg_has_role(oid, session_user, 'MEMBER')
      AND NOT pg_has_role(oid, 'pg_signal_backend', 'MEMBER') AS one_way FROM to_regrole(quote_ident($1)) AS oid`, [reader]);
  if (!role?.one_way) throw new FixedError('metrics_stop_login');
  const over = async () => (await stopper.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_get_activity(NULL)
    WHERE usesysid = $1 AND xact_start < now() - make_interval(secs => $2)`, [role.oid, timeout_s])).rowCount ?? 0;
  const count = await over();
  if (!count) return;
  await new Promise((done) => setTimeout(done, GONE_MS));
  const still = await over();
  if (count > still) log.warn({ event: 'metrics_left_over_stopped', event_id, count: count - still });
  if (still) left(still);
}

// The start time keeps a reused process id safe. The database answers once the process is gone, or false after STOP_MS.
async function stop(stopper: Client, { pid, since }: Backend) {
  const { rows } = await stopper.query<{ gone: boolean }>(`SELECT pg_terminate_backend(pid, ${STOP_MS}) AS gone FROM pg_stat_get_activity($1)
    WHERE extract(epoch FROM backend_start)::text = $2`, [pid, since]);
  if (rows.some(({ gone }) => !gone)) throw new FixedError('metrics_left_running');
}

function query(client: Client, sql: string): Promise<Answer> {
  // As a subquery the statement can only be a query: a COPY, which the cursor cannot take, or a command is a syntax error.
  // The extended protocol takes one statement, and the cursor stops the database after the rows it asked for.
  let end = sql.length;
  while (/[;\s]/.test(sql.charAt(end - 1))) end--;
  const wrapped = WRAP.join(sql.slice(0, end));
  const cursor = client.query(new Cursor<(string | null)[]>(wrapped, [], { rowMode: 'array', types: AS_TEXT }));
  // One read, because the database stops its clock between reads, and a query may change its own settings: a later read
  // would then run without a time limit. One row more than an answer holds shows that there are more.
  return new Promise((done, fail) => {
    cursor.read(MAX_ROWS + 1, (error, found, result) => {
      if (error) { fail(error); return; }
      const columns = result.fields.map(({ name }) => name);
      const rows: (string | null)[][] = [];
      // The whole answer as the model gets it, with its braces and keys.
      let size = Buffer.byteLength(JSON.stringify({ columns, rows, truncated: false }));
      if (size > OUTPUT_CAP) { fail(new TooLarge()); return; }
      for (const row of found) {
        size += Buffer.byteLength(JSON.stringify(row)) + 1;
        if (size > OUTPUT_CAP || rows.length === MAX_ROWS) break;
        rows.push(row);
      }
      // Without its first row an answer would read as no data.
      if (found.length && !rows.length) { fail(new TooLarge()); return; }
      done({ columns, rows, truncated: rows.length < found.length });
    });
  });
}

// What Postgres refused, without its message, which quotes values from the tables: its fixed five-character code, and the
// model's own query from the place that the code is about.
function refusal({ code, position }: DatabaseError, sql: string) {
  const near = position ? [...sql].slice(Math.max(0, Number(position) - 1 - WRAP[0].length)).slice(0, NEAR).join('') : '';
  return { error: 'the database refused the query', code, ...near && { near } };
}

// The model's one way to read metrics: a query runs in this process, so the sandbox holds neither the login nor a way
// to the database. What it may read is the login's own grants; the rest here bounds one call. The connections close with the
// call, so a database that sleeps when idle can. The log line never carries the query, a row or Postgres's message.
export function metricsTool(settings: Settings, event_id?: string, fail: Fail = () => {}): ToolSet {
  return {
    metrics: tool({
      description: 'Run one read-only SQL query (SELECT, WITH or VALUES) on the metrics database (PostgreSQL) and get {columns, rows, truncated}, '
        + `each value as text. At most ${MAX_ROWS} rows and ${OUTPUT_CAP} bytes come back, so aggregate and filter in SQL. `
        + 'information_schema.columns lists what you may read. {error} says what went wrong, with the SQLSTATE as code and the query from the wrong place as near; after metrics_unreachable or '
        + 'no answer in time, the value is unknown.',
      inputSchema: z.object({ sql: z.string().min(1) }),
      execute: ({ sql }, { abortSignal }) => {
        let stopping: Promise<void> | undefined;
        const call = async () => {
          const started = performance.now();
          const left_running = (more: object) => {
            log.warn({ event: 'metrics_left_running', event_id, ...more });
            fail('metrics_left_running');
          };
          const line = (outcome: string, answer?: Answer) => ({ event: 'tool_call', event_id, tool: 'metrics',
            rows: answer?.rows.length ?? null, ms: Math.round(performance.now() - started),
            truncated: answer?.truncated ?? false, outcome });
          let client: Client | undefined;
          let stopper: Client | undefined;
          let backend: Backend | undefined;
          let ended = false;
          let too_large = false;
          // One clock for the whole call, from connecting to the last row. The race is needed because a client that is
          // ended while it connects never settles its connect.
          const clock = AbortSignal.timeout(settings.timeout_s * 1000);
          const signal = abortSignal ? AbortSignal.any([abortSignal, clock]) : clock;
          const stopped = aborted(signal);
          try {
            signal.throwIfAborted();
            client = connected(settings.url_env);
            stopper = connected(settings.stop_url_env, { query_timeout: CONNECT_MS });
            // First, because a query left behind could end the reading login's new connection.
            await Promise.race([watch(stopper, client.user!, settings.timeout_s, (count) => left_running({ count }), event_id), stopped]);
            backend = await Promise.race([begin(client, settings.timeout_s), stopped]);
            const { stream } = client.connection;
            let received = 0;
            stream.on('data', (chunk: Buffer) => {
              received += chunk.length;
              if (received > READ_CAP) { too_large = true; stream.destroy(); }
            });
            const answer = await Promise.race([query(client, sql), stopped]);
            ended = true;
            log.info(line('ok', answer));
            return answer;
          } catch (error) {
            ended = error instanceof DatabaseError;
            if (abortSignal?.aborted) {
              log.warn(line('stopped'));
              throw error;
            }
            // 57014: the database's own clock ended the query first.
            if (clock.aborted || (error instanceof DatabaseError && error.code === '57014')) {
              log.warn(line('timed_out'));
              return { error: `no answer within ${settings.timeout_s} s` };
            }
            if (too_large || error instanceof TooLarge) {
              log.info(line('failed'));
              return { error: 'the answer is too large: select fewer rows, or fewer or shorter columns' };
            }
            // Postgres refused this query, so the model can correct it. Class 08 is a lost connection, except 08P01, a
            // query with a parameter; 57P a server that stops.
            if (backend && error instanceof DatabaseError && !/^(08(?!P01)|57P)/.test(error.code ?? '')) {
              log.info(line('failed'));
              return refusal(error, sql);
            }
            // Of a refusal by Postgres, its fixed five-character code, such as 28P01 for a wrong password.
            log.warn({ ...line('error'), ...failure(error), ...(error instanceof DatabaseError ? { code: error.code } : {}) });
            fail('metrics_unreachable');
            return { error: 'metrics_unreachable' };
          } finally {
            void client?.end().catch(() => {});
            const close = () => { void stopper?.end().catch(() => {}); };
            // The next call waits for this, but the reply goes on.
            if (stopper && backend && !ended) stopping = stop(stopper, backend).catch((error: unknown) => {
              left_running({ ...failure(error), ...(error instanceof DatabaseError ? { code: error.code } : {}) });
            }).finally(close);
            else close();
          }
        };
        const answer = ahead.then(call);
        ahead = answer.catch(() => {}).then(() => stopping);
        return abortSignal ? Promise.race([answer, aborted(abortSignal)]) : answer;
      },
    }),
  };
}

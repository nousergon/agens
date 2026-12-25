import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import { metricsTool } from '../src/metrics.js';
import { log } from '../src/runtime.js';

// A throwaway PostgreSQL, as the machine's own packages install it. initdb refuses root, so root skips these.
const versions = '/usr/lib/postgresql';
const bin = existsSync(versions) ? join(versions, readdirSync(versions).sort().at(-1)!, 'bin') : undefined;
const available = bin !== undefined && existsSync(join(bin, 'initdb')) && process.getuid?.() !== 0;
const run = (program: string, ...args: string[]) => execFileSync(join(bin!, program), args, { stdio: 'pipe' }).toString();
let dir: string;
let port: number;
let info: { mock: { calls: unknown[][] } };
let warn: { mock: { calls: unknown[][] } };

const freePort = async () => {
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const { port: free } = server.address() as AddressInfo;
  await new Promise((done) => server.close(done));
  return free;
};
const owner = (sql: string) => run('psql', '-h', '127.0.0.1', '-p', String(port), '-U', 'owner', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-Atqc', sql);

beforeAll(async () => {
  if (!available) return;
  dir = mkdtempSync(join(tmpdir(), 'agens-pg-'));
  port = await freePort();
  run('initdb', '-D', join(dir, 'data'), '-U', 'owner', '--auth=trust', '--no-sync');
  run('pg_ctl', '-D', join(dir, 'data'), '-w', '-l', join(dir, 'log'), '-o', `-p ${port} -c listen_addresses=127.0.0.1,127.0.0.2 -k ''`, 'start');
  owner(`CREATE SCHEMA shown; CREATE TABLE shown.cost (day date, usd numeric, note text);
    INSERT INTO shown.cost VALUES ('2026-01-02', 12345678901234567.89, NULL); CREATE TABLE private (key text);
    CREATE ROLE reader LOGIN PASSWORD 'p@ss'; GRANT USAGE ON SCHEMA shown TO reader; GRANT SELECT ON shown.cost TO reader;
    CREATE ROLE stopper LOGIN IN ROLE reader`);
}, 60_000);
afterAll(() => {
  if (!available) return;
  run('pg_ctl', '-D', join(dir, 'data'), '-m', 'immediate', 'stop');
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  info = vi.spyOn(log, 'info').mockImplementation(() => log);
  warn = vi.spyOn(log, 'warn').mockImplementation(() => log);
  vi.stubEnv('METRICS_URL', `postgresql://reader:p%40ss@127.0.0.1:${port}/postgres?sslmode=require`);
  vi.stubEnv('METRICS_STOP_URL', `postgresql://stopper:x@127.0.0.1:${port}/postgres`);
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

const LOGINS = { url_env: 'METRICS_URL', stop_url_env: 'METRICS_STOP_URL' };
const ask = (sql: string, timeout_s = 30, abortSignal?: AbortSignal) => metricsTool({ ...LOGINS, timeout_s }, 'example-event')
  .metrics!.execute!({ sql }, { toolCallId: 'x', messages: [], context: {}, ...(abortSignal ? { abortSignal } : {}) });

const running = () => owner(`SELECT count(*) FROM pg_stat_activity WHERE usename = 'reader'`).trim();

it.skipIf(!available)('a metrics answer keeps each number and date exactly as the database prints it, names its columns even without rows, and leaves no connection open', async () => {
  await expect(ask('SELECT day, usd, note FROM shown.cost')).resolves.toEqual({ columns: ['day', 'usd', 'note'],
    rows: [['2026-01-02', '12345678901234567.89', null]], truncated: false });
  await expect(ask('SELECT day FROM shown.cost WHERE false')).resolves.toEqual({ columns: ['day'], rows: [], truncated: false });
  await vi.waitFor(() => expect(owner(`SELECT count(*) FROM pg_stat_activity WHERE usename = 'reader'`).trim()).toBe('0'));
  expect(info.mock.calls[0]![0]).toMatchObject({ event: 'tool_call', event_id: 'example-event', tool: 'metrics', rows: 1, outcome: 'ok' });
  expect(JSON.stringify(info.mock.calls)).not.toMatch(/shown|12345678901234567/);
});

it.skipIf(!available)('a query that writes, leaves the granted schema, or chains statements is refused with the database\'s code and the place in the query, never its message', async () => {
  owner(`GRANT INSERT ON shown.cost TO reader; CREATE FUNCTION shown.put() RETURNS int LANGUAGE sql
    AS 'INSERT INTO shown.cost VALUES (now()) RETURNING 1'`);
  const refusals: [string, string, string?][] = [['SELECT shown.put()', '25006'], ['INSERT INTO shown.cost VALUES (now())', '42601', 'INTO shown.cost VALUES (now())'],
    ['SELECT key FROM private', '42501'], ['SELECT 1; DROP TABLE shown.cost', '42601', '; DROP TABLE shown.cost'], ['SELECT day, eur FROM shown.cost', '42703', 'eur FROM shown.cost'],
    ['SELECT $1::int', '08P01'], ['SELECT note::int FROM (SELECT day::text AS note FROM shown.cost) AS t', '22P02']];
  for (const [sql, code, near] of refusals) await expect(ask(sql)).resolves.toEqual({ error: 'the database refused the query', code, ...(near && { near }) });
  expect(info.mock.calls.map(([line]) => (line as { outcome: string }).outcome)).toEqual(Array(refusals.length).fill('failed'));
  expect(JSON.stringify(info.mock.calls)).not.toMatch(/private|read-only/);
});

it.skipIf(!available)('a statement the cursor cannot take, or one value too large for memory, is refused and never ends the agent', async () => {
  await expect(ask('COPY (SELECT 1) TO STDOUT')).resolves.toMatchObject({ code: '42601' });
  await expect(ask('SELECT 1) AS answer; COPY (SELECT 1) TO STDOUT; SELECT * FROM (SELECT 1')).resolves.toMatchObject({ code: '42601' });
  await expect(ask(`SELECT repeat('x', 200000000)`)).resolves.toEqual({ error: expect.stringContaining('too large') });
  await expect(ask('WITH a AS (SELECT 1 AS n) SELECT n, n FROM a -- the same twice')).resolves.toMatchObject({ rows: [['1', '1']] });
  await expect(ask('SELECT 1; \n')).resolves.toMatchObject({ rows: [['1']] });
});

it.skipIf(!available)('a large answer is cut and marked, so it can neither fill memory nor the model\'s context', async () => {
  await expect(ask('SELECT generate_series(1, 100000000)')).resolves.toMatchObject({ rows: { length: 1000 }, truncated: true });
  await expect(ask(`SELECT repeat('x', 5000) FROM generate_series(1, 9)`)).resolves.toMatchObject({ rows: { length: 3 }, truncated: true });
  // Rows of one byte more each time, so one of them ends where the answer's own braces and keys no longer fit.
  for (let width = 340; width < 400; width++) {
    const answer = await ask(`SELECT repeat('x', ${width}) FROM generate_series(1, 100)`);
    expect(Buffer.byteLength(JSON.stringify(answer))).toBeLessThanOrEqual(16 * 1024);
  }
  await expect(ask('SELECT 1 FROM generate_series(1, 1000)')).resolves.toMatchObject({ rows: { length: 1000 }, truncated: false });
  await expect(ask(`SELECT repeat('x', 20000)`)).resolves.toEqual({ error: expect.stringContaining('too large') }); // never an answer without rows
  const names = Array.from({ length: 400 }, (_, n) => `1 AS ${'x'.repeat(50)}${n}`);
  await expect(ask(`SELECT ${names.join()} WHERE false`)).resolves.toEqual({ error: expect.stringContaining('too large') });
  await expect(ask(`SELECT '${'x'.repeat(50_000)}'::int`)).resolves.toEqual({ code: '22P02', error: 'the database refused the query', near: `'${'x'.repeat(79)}` });
});

it.skipIf(!available)('a query that takes too long ends on time, also when each of its rows comes quickly', async () => {
  for (const sql of ['SELECT pg_sleep(30)', 'SELECT pg_sleep(0.02) FROM generate_series(1, 900)']) {
    const started = performance.now();
    await expect(ask(sql, 2)).resolves.toEqual({ error: 'no answer within 2 s' });
    expect(performance.now() - started).toBeLessThan(3000);
  }
  await vi.waitFor(() => expect(owner(`SELECT count(*) FROM pg_stat_activity WHERE usename = 'reader'`).trim()).toBe('0'), 5000);
});

it('a reply that runs out of time is not held by a database that never answers the connection', async () => {
  const silent = createServer(() => {});
  await new Promise<void>((done) => silent.listen(0, '127.0.0.1', done));
  vi.stubEnv('METRICS_URL', `postgresql://reader:x@127.0.0.1:${(silent.address() as AddressInfo).port}/postgres`);
  await expect(ask('SELECT 1', 30, AbortSignal.timeout(200))).rejects.toThrow();
  await expect(ask('SELECT 1', 30, AbortSignal.abort())).rejects.toThrow();
  silent.close();
});

it.skipIf(!available)('a reply that runs out of time stops waiting for its query at once, and the query is stopped, whatever it set or caught', async () => {
  const deadline = new AbortController();
  const asked = ask('SELECT pg_sleep(60)', 60, deadline.signal);
  await vi.waitFor(() => expect(running()).toBe('1'));
  deadline.abort();
  await expect(asked).rejects.toThrow();
  await vi.waitFor(() => expect(running()).toBe('0'), 5000);
  expect(warn.mock.calls.map(([line]) => (line as { outcome: string }).outcome)).toEqual(['stopped']);
  const unbound = `WITH a AS MATERIALIZED (SELECT set_config('statement_timeout', '0', true))
    SELECT CASE WHEN n > 60 THEN pg_sleep(60)::text END FROM a, generate_series(1, 100) AS n`;
  await expect(ask(unbound, 2)).resolves.toEqual({ error: 'no answer within 2 s' });
  await vi.waitFor(() => expect(running()).toBe('0'), 5000);
  owner(`CREATE FUNCTION shown.stubborn() RETURNS int LANGUAGE plpgsql AS $$ BEGIN
    LOOP BEGIN PERFORM pg_sleep(60); EXCEPTION WHEN query_canceled THEN NULL; END; END LOOP; END $$`);
  const started = performance.now();
  await expect(ask('SELECT shown.stubborn()', 2)).resolves.toEqual({ error: 'no answer within 2 s' });
  expect(performance.now() - started).toBeLessThan(3000);
  await vi.waitFor(() => expect(running()).toBe('0'), 5000);
}, 20_000);

it.skipIf(!available)('queries that all run out of time at once are all stopped within a small connection limit, and none is counted as left', async () => {
  owner('ALTER ROLE reader CONNECTION LIMIT 2');
  const failed = vi.fn<(reason: string) => void>();
  const { execute } = metricsTool({ ...LOGINS, timeout_s: 1 }, 'example-event', failed).metrics!;
  const waits = new AbortController();
  const calls = [1, 2, 3].map(() => execute!({ sql: 'SELECT shown.stubborn()' }, { toolCallId: 'x', messages: [], context: {} }));
  const waiting = execute!({ sql: 'SELECT 1' }, { toolCallId: 'x', messages: [], context: {}, abortSignal: waits.signal });
  waits.abort(new Error('reply over'));
  await expect(waiting).rejects.toThrow('reply over');
  await expect(Promise.all(calls)).resolves.toEqual(Array(3).fill({ error: 'no answer within 1 s' }));
  await vi.waitFor(() => expect(running()).toBe('0'), 5000);
  await expect(ask('SELECT 1 AS one')).resolves.toMatchObject({ rows: [['1']] });
  expect(failed).not.toHaveBeenCalled();
  owner('ALTER ROLE reader CONNECTION LIMIT -1');
}, 20_000);

it.skipIf(!available)('a query that a dead process left behind, with its time limit off, is stopped by the next call', async () => {
  owner('CREATE ROLE reads; GRANT USAGE ON SCHEMA shown TO reads; GRANT reads TO reader; ALTER ROLE reader SET role = reads'); // the login still owns its processes
  spawn(join(bin!, 'psql'), ['-h', '127.0.0.1', '-p', String(port), '-U', 'reader', '-d', 'postgres', '-c', 'SELECT shown.stubborn()'], { stdio: 'ignore' });
  await vi.waitFor(() => expect(running()).toBe('1'), 5000);
  await expect(ask('SELECT 1')).resolves.toMatchObject({ rows: [['1']] }); // still within its time, so it may be another process's call
  await vi.waitFor(() => expect(running()).toBe('1'), 5000);
  await expect(ask('SELECT pg_sleep(1.5)', 2)).resolves.toMatchObject({ truncated: false });
  await expect(ask('SELECT 1', 1)).resolves.toMatchObject({ rows: [['1']] });
  await vi.waitFor(() => expect(running()).toBe('0'), 5000);
  expect(warn.mock.calls).toEqual([[{ event: 'metrics_left_over_stopped', event_id: 'example-event', count: 1 }]]);
  owner('ALTER ROLE reader RESET role');
}, 20_000);

it.skipIf(!available)('a query that kills every process it may signal is still stopped, by its own call or by the next after its process died', async () => {
  owner(`CREATE FUNCTION shown.hostile() RETURNS int LANGUAGE plpgsql AS $$ BEGIN LOOP BEGIN PERFORM pg_sleep(0.001), pg_stat_clear_snapshot();
    PERFORM pg_terminate_backend(pid) FROM pg_stat_activity WHERE pid <> pg_backend_pid(); EXCEPTION WHEN OTHERS THEN
    BEGIN PERFORM pg_terminate_backend(pid) FROM pg_stat_activity WHERE pid <> pg_backend_pid() AND usename = session_user; EXCEPTION WHEN OTHERS THEN NULL; END;
    END; END LOOP; END $$`);
  await expect(ask('SELECT shown.hostile()', 2)).resolves.toEqual({ error: 'no answer within 2 s' });
  await vi.waitFor(() => expect(running()).toBe('0'), 5000);
  spawn(join(bin!, 'psql'), ['-h', '127.0.0.1', '-p', String(port), '-U', 'reader', '-d', 'postgres', '-c', 'SELECT shown.hostile()'], { stdio: 'ignore' });
  await vi.waitFor(() => expect(running()).toBe('1'), 5000);
  await new Promise((done) => setTimeout(done, 1500));
  await expect(ask('SELECT 1', 1)).resolves.toMatchObject({ rows: [['1']] });
  await vi.waitFor(() => expect(running()).toBe('0'), 5000);
}, 20_000);

it.skipIf(!available)('no query runs under a stopping login that could not stop it, or that it could stop', async () => {
  owner('CREATE ROLE other LOGIN');
  for (const login of ['reader', 'other']) {
    vi.stubEnv('METRICS_STOP_URL', `postgresql://${login}:x@127.0.0.1:${port}/postgres`);
    await expect(ask('SELECT 1')).resolves.toEqual({ error: 'metrics_unreachable' });
  }
  expect(warn.mock.calls.map(([line]) => line)).toMatchObject(Array(2).fill({ outcome: 'error', error: 'metrics_stop_login' }));
});

it.skipIf(!available)('a query that could not be stopped is logged and counted', async () => {
  const failed = vi.fn<(reason: string) => void>();
  const asked = metricsTool({ ...LOGINS, timeout_s: 1 }, 'example-event', failed).metrics!
    .execute!({ sql: 'SELECT shown.stubborn()' }, { toolCallId: 'x', messages: [], context: {} });
  await vi.waitFor(() => expect(running()).toBe('1'));
  owner(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = 'stopper'`);
  await expect(asked).resolves.toEqual({ error: 'no answer within 1 s' });
  await vi.waitFor(() => expect(failed.mock.calls).toEqual([['metrics_left_running']]), 5000);
  expect(warn.mock.calls.at(-1)![0]).toMatchObject({ event: 'metrics_left_running', event_id: 'example-event' });
  owner(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = 'reader'`);
});

it.skipIf(!available)('a login is never sent over a connection that is not encrypted, even when the URL turns encryption off', async () => {
  vi.stubEnv('METRICS_URL', `postgresql://reader:p%40ss@127.0.0.2:${port}/postgres?sslmode=disable`);
  await expect(ask('SELECT 1')).resolves.toEqual({ error: 'metrics_unreachable' });
});

it('a config that hands the metrics login to the sandbox, or has no tool loop to run the tool in, is refused', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'agens-metrics-config-')), 'config.json');
  const load = (extra: object) => {
    writeFileSync(file, JSON.stringify({ workspace: 'TEXAMPLE', app: 'AEXAMPLE', bot_user: 'UBOT', users: ['UREADER'], channels: [],
      context_path: 'role.md', context_sha256: '0'.repeat(64), state_path: 'state.db',
      router: { base_url: 'https://router.example/v1', key_env: 'EXAMPLE_KEY', models: ['example'] },
      metrics: LOGINS, ...extra }));
    return loadConfig(file);
  };
  expect(load({ bash: { workdir: '/work' } }).metrics).toEqual({ ...LOGINS, timeout_s: 30 });
  expect(() => load({})).toThrow('invalid_config');
  for (const URL of Object.values(LOGINS)) expect(() => load({ bash: { workdir: '/work', env: { URL } } })).toThrow('invalid_config');
  rmSync(dirname(file), { recursive: true });
});

it('a database that refuses the login or cannot be reached is reported as unreachable, never as an empty answer, without its address', async () => {
  vi.stubEnv('METRICS_URL', `postgresql://reader:p%40ss@localhost:${await freePort()}/postgres`);
  const unreachable = vi.fn<(reason: string) => void>();
  await expect(metricsTool({ ...LOGINS, timeout_s: 30 }, 'example-event', unreachable).metrics!
    .execute!({ sql: 'SELECT 1' }, { toolCallId: 'x', messages: [], context: {} })).resolves.toEqual({ error: 'metrics_unreachable' });
  expect(unreachable.mock.calls).toEqual([['metrics_unreachable']]); // the heartbeat's count of calls that could not run
  vi.stubEnv('METRICS_URL', 'postgresql://127.0.0.1/postgres'); // no login of its own, so none is taken from the environment
  await expect(ask('SELECT 1')).resolves.toEqual({ error: 'metrics_unreachable' });
  vi.stubEnv('METRICS_URL', undefined);
  await expect(ask('SELECT 1')).resolves.toEqual({ error: 'metrics_unreachable' });
  expect(warn.mock.calls.map(([line]) => line)).toMatchObject([{ outcome: 'error', code: 'ECONNREFUSED' }, { error: 'missing_credential' }, { error: 'missing_credential' }]);
  expect(JSON.stringify(warn.mock.calls)).not.toMatch(/reader|p@ss|localhost/);
});

// The last test here: its query runs for a minute or more, until the server is stopped.
it.skipIf(!available)('a query the server cannot interrupt is reported by its own call and by each later one, which still answers', async () => {
  const failed = vi.fn<(reason: string) => void>();
  const metrics = (sql: string) => metricsTool({ ...LOGINS, timeout_s: 1 }, 'example-event', failed).metrics!
    .execute!({ sql }, { toolCallId: 'x', messages: [], context: {} });
  await expect(metrics(`SELECT xpath('count(//*[count(//*[count(//*)>1])>1])', ('<a>'||repeat('<b/>',2500)||'</a>')::xml)`)).resolves.toEqual({ error: 'no answer within 1 s' });
  await expect(metrics('SELECT 1')).resolves.toMatchObject({ rows: [['1']] });
  expect(failed.mock.calls).toEqual([['metrics_left_running'], ['metrics_left_running']]);
  expect(warn.mock.calls.at(-1)![0]).toEqual({ event: 'metrics_left_running', event_id: 'example-event', count: 1 });
}, 30_000);

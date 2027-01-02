import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createVitest } from 'vitest/node';

const ROOT = join(import.meta.dirname, '..');
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'mutation-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function run(script: string, ...args: string[]) {
  // The nightly run sets variables that the script reads.
  const env = { ...process.env, VITEST_TEST_COUNT: undefined, GITHUB_STEP_SUMMARY: undefined };
  return spawnSync(process.execPath, [join(ROOT, 'scripts', script), ...args], { cwd: ROOT, env, encoding: 'utf8' });
}

/** Writes a report on one source file: its tests by ID, and the IDs that kill each of its mutants. */
function report(source: string, tests: Record<string, string>, kills: string[][]): string {
  const path = join(dir, `${source}.json`);
  writeFileSync(path, JSON.stringify({
    schemaVersion: '1.0',
    thresholds: { high: 80, low: 60 },
    files: { [`src/${source}.ts`]: { language: 'typescript', source: '', mutants: kills.map((killedBy, id) => ({
      id: String(id), mutatorName: 'BooleanLiteral', status: 'Killed', killedBy,
      location: { start: { line: 1, column: 1 }, end: { line: 1, column: 2 } },
    })) } },
    testFiles: { 'test/a.test.ts': { tests: Object.entries(tests).map(([id, name]) => ({ id, name })) } },
  }));
  return path;
}

it('puts every source file in exactly one part', () => {
  const parts = Array.from({ length: 8 }, (_, index) => run('mutation_parts.mjs', String(index + 1), '8').stdout.trim());
  const files = readdirSync(join(ROOT, 'src'), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(ROOT.length + 1));
  expect(parts.flatMap((part) => part.split(',')).sort()).toEqual(files.sort());
}, 30_000);

// Stryker runs a changed module's related tests only, in every part.
it('relates every test that runs the CLI in a child process to the modules of the CLI', async () => {
  const users = readdirSync(import.meta.dirname).map((file) => join(import.meta.dirname, file))
    .filter((file) => file.endsWith('.test.ts') && /^import .* from '\.\/child\.js'/m.test(readFileSync(file, 'utf8')));
  expect(users).not.toEqual([]);
  const vitest = await createVitest('test', { root: ROOT, watch: false, related: ['src/cli.ts'] });
  try {
    const related = await vitest.getRelevantTestSpecifications();
    expect(related.map(({ moduleId }) => moduleId)).toEqual(expect.arrayContaining(users));
  } finally {
    await vitest.close();
  }
}, 30_000);

it('names only a test that kills alone in no report, though its ID differs between them', () => {
  const first = report('one', { 0: 'first', 1: 'second', 2: 'never' }, [['0'], ['1', '2']]);
  const second = report('two', { 0: 'never', 1: 'first', 2: 'second' }, [['2'], ['0', '1']]);
  const { status, stderr } = run('unique_kills.mjs', first, second);
  expect(stderr).toBe('Zero unique kills: test/a.test.ts: never\n');
  expect(status).toBe(1);
});

it('judges nothing when a report is missing, and names it', () => {
  const missing = join(dir, 'mutation-report-2', 'mutation.json');
  const { status, stdout, stderr } = run('unique_kills.mjs', report('one', { 0: 'first' }, [['0']]), missing);
  expect(status).toBe(1);
  expect(stdout).toBe('');
  expect(stderr).toContain(`Cannot read the report ${missing}: ENOENT`);
});

it('judges nothing when a report holds no mutated files, and names it', () => {
  const empty = join(dir, 'empty.json');
  writeFileSync(empty, '{"files":{}}');
  const { status, stdout, stderr } = run('unique_kills.mjs', report('one', { 0: 'first' }, [['0']]), empty);
  expect(status).toBe(1);
  expect(stdout).toBe('');
  expect(stderr).toContain(`No mutated files in ${empty}`);
});

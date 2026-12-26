import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';

const TOOL = join(import.meta.dirname, '..', 'tools', 'architecture-check');

function run(rows: string[], files: string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'architecture-check-'));
  try {
    mkdirSync(join(dir, 'src'));
    // A file outside src must not satisfy a module row.
    writeFileSync(join(dir, 'gone.ts'), '');
    for (const file of files) writeFileSync(join(dir, 'src', file), '');
    writeFileSync(join(dir, 'ARCHITECTURE.md'), [
      '# Architecture', '',
      '| Module | Responsibility |',
      '| --- | --- |',
      ...rows.map((row) => `| \`${row}\` | Does a thing. |`),
      '',
    ].join('\n'));
    return spawnSync(TOOL, [dir], { encoding: 'utf8' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

it('names a missing row and a stale row, sorted, and passes a matching tree', () => {
  const bad = run(['kept.ts', 'gone.ts'], ['kept.ts', 'missing.ts']);
  expect(bad.status).toBe(1);
  expect(bad.stdout.trimEnd().split('\n')).toEqual(['gone.ts', 'missing.ts']);

  const clean = run(['kept.ts'], ['kept.ts']);
  expect(clean.status).toBe(0);
  expect(clean.stdout).toBe('');
});

import console from 'node:console';
import { appendFileSync, readFileSync } from 'node:fs';
import process from 'node:process';
import { calculateMetrics } from 'mutation-testing-metrics';

const reportPath = process.argv[2] ?? 'reports/mutation/mutation.json';
/** @type {import('mutation-testing-report-schema').MutationTestResult} */
const report = JSON.parse(readFileSync(reportPath, 'utf8'));
const tests = new Map();

for (const [file, { tests: definitions }] of Object.entries(report.testFiles ?? {})) {
  for (const { id, name } of definitions) {
    if (tests.has(id)) throw new Error(`Duplicate test ID ${id} in ${reportPath}`);
    tests.set(id, { file, name, kills: 0, unique: 0 });
  }
}
if (!tests.size) throw new Error(`No test inventory in ${reportPath}`);
// The Vitest runner keys tests by title within a file and coalesces repeated titles. VITEST_TEST_COUNT counts only the
// tests related to the mutated files, as Stryker runs them (.github/workflows/mutation.yml).
const expected = process.env.VITEST_TEST_COUNT;
if (expected !== undefined && Number(expected) !== tests.size) {
  throw new Error(`Vitest ran ${expected} tests, but Stryker reported ${tests.size}. Check for repeated test titles.`);
}

for (const { mutants } of Object.values(report.files)) {
  for (const mutant of mutants) {
    if (mutant.status !== 'Killed') continue;
    const killers = new Set(mutant.killedBy);
    if (!killers.size) throw new Error(`Missing killedBy for mutant ${mutant.id}`);
    for (const id of killers) {
      const test = tests.get(id);
      if (!test) throw new Error(`Mutant ${mutant.id} names unknown test ID ${id}`);
      test.kills++;
      if (killers.size === 1) test.unique++;
    }
  }
}

const rows = [...tests.values()].sort((a, b) =>
  a.file.localeCompare(b.file) || a.name.localeCompare(b.name));
const { mutationScore } = calculateMetrics(report.files).metrics;
const score = Number.isFinite(mutationScore) ? `${mutationScore.toFixed(2)}%` : 'Unavailable';
const zeroUnique = rows.filter(({ unique }) => unique === 0);
const totals = [`Mutation score: ${score}`, `Tests: ${rows.length}`];
const output = [
  totals.join('\n\n'),
  '',
  '| File | Test | Mutants killed | Unique kills |',
  '| --- | --- | ---: | ---: |',
  ...rows.map(({ file, name, kills, unique }) =>
    `| ${cell(file)} | ${cell(name)} | ${kills} | ${unique} |`),
].join('\n');
console.log(output);
if (process.env.GITHUB_STEP_SUMMARY) {
  const summary = [...totals, `Tests with zero unique kills: ${zeroUnique.length}`].join('  \n');
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
}

for (const { file, name } of zeroUnique) {
  console.error(`Zero unique kills: ${file}: ${name}`);
  process.exitCode = 1;
}

/** @param {string} text */
function cell(text) {
  return text.replaceAll('\\', '\\\\').replaceAll('|', '\\|').replace(/[\r\n]+/g, ' ');
}

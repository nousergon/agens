import console from 'node:console';
import { appendFileSync, readFileSync } from 'node:fs';
import process from 'node:process';
import { calculateMetrics } from 'mutation-testing-metrics';

// Takes the reports of all parts of a run, or the one report of a run on one's own computer.
const reportPaths = process.argv.length > 2 ? process.argv.slice(2) : ['reports/mutation/mutation.json'];
/** @type {import('mutation-testing-report-schema').FileResultDictionary} */
const files = {};
const tests = new Map();

for (const reportPath of reportPaths) {
  const report = readReport(reportPath);
  // A test's ID holds only within its report; its file and name are the same in all of them.
  const testsById = new Map();
  for (const [file, { tests: definitions }] of Object.entries(report.testFiles ?? {})) {
    for (const { id, name } of definitions) {
      if (testsById.has(id)) throw new Error(`Duplicate test ID ${id} in ${reportPath}`);
      const key = JSON.stringify([file, name]);
      if (!tests.has(key)) tests.set(key, { file, name, kills: 0, unique: 0 });
      testsById.set(id, tests.get(key));
    }
  }
  if (!testsById.size) throw new Error(`No test inventory in ${reportPath}`);

  for (const [file, result] of Object.entries(report.files)) {
    if (Object.hasOwn(files, file)) throw new Error(`${reportPath} repeats ${file} from another report`);
    files[file] = result;
    for (const mutant of result.mutants) {
      if (mutant.status !== 'Killed') continue;
      const killers = new Set(mutant.killedBy?.map((id) => {
        const test = testsById.get(id);
        if (!test) throw new Error(`Mutant ${mutant.id} names unknown test ID ${id} in ${reportPath}`);
        return test;
      }));
      if (!killers.size) throw new Error(`Missing killedBy for mutant ${mutant.id} in ${reportPath}`);
      for (const test of killers) {
        test.kills++;
        if (killers.size === 1) test.unique++;
      }
    }
  }
}
// The Vitest runner keys tests by title within a file and coalesces repeated titles. VITEST_TEST_COUNT counts only the
// tests related to the mutated files, as Stryker runs them (.github/workflows/mutation.yml).
const expected = process.env.VITEST_TEST_COUNT;
if (expected !== undefined && Number(expected) !== tests.size) {
  throw new Error(`Vitest ran ${expected} tests, but Stryker reported ${tests.size}. Check for repeated test titles.`);
}

const rows = [...tests.values()].sort((a, b) =>
  a.file.localeCompare(b.file) || a.name.localeCompare(b.name));
const { mutationScore } = calculateMetrics(files).metrics;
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

/**
 * @param {string} path
 * @returns {import('mutation-testing-report-schema').MutationTestResult}
 */
function readReport(path) {
  let report;
  try {
    report = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new Error(`Cannot read the report ${path}: ${error.code ?? error.name}`);
  }
  if (!Object.keys(report?.files ?? {}).length) throw new Error(`No mutated files in ${path}`);
  return report;
}

/** @param {string} text */
function cell(text) {
  return text.replaceAll('\\', '\\\\').replaceAll('|', '\\|').replace(/[\r\n]+/g, ' ');
}

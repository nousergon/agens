// Prints the source files of one part of the mutation run, separated by commas as Stryker's --mutate takes them:
// node scripts/mutation_parts.mjs PART PARTS, with PART from 1 to PARTS.
import console from 'node:console';
import { globSync, readFileSync } from 'node:fs';
import process from 'node:process';

const [part, count] = process.argv.slice(2).map(Number);
if (!Number.isInteger(part) || !Number.isInteger(count) || part < 1 || part > count) {
  throw new Error('Usage: mutation_parts.mjs PART PARTS, with PART from 1 to PARTS');
}

const { mutate } = JSON.parse(readFileSync('stryker.config.json', 'utf8'));
// Each part works out the same shares on its own machine, so files of equal length need a fixed order.
const sources = globSync(mutate)
  .map((file) => ({ file, lines: readFileSync(file, 'utf8').split('\n').length }))
  .sort((a, b) => b.lines - a.lines || (a.file < b.file ? -1 : 1));
if (sources.length < count) throw new Error(`${sources.length} source files cannot fill ${count} parts`);

const parts = Array.from({ length: count }, () => ({ files: [], lines: 0 }));
for (const { file, lines } of sources) {
  const smallest = parts.reduce((least, candidate) => candidate.lines < least.lines ? candidate : least);
  smallest.files.push(file);
  smallest.lines += lines;
}
console.log(parts[part - 1].files.join(','));

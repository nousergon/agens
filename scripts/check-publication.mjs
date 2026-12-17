import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import process from 'node:process';

const patterns = {
  'cloud resource name': /arn:aws[a-z-]*:[a-z0-9-]*:[a-z0-9-]*:\d{12}:/,
  'cloud account id': /account[^\n]{0,20}\b\d{12}\b/i,
  'access key id': /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  'private key block': /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  'instance id': /\bi-[0-9a-f]{17}\b/,
  'Slack token': /\bxox(?:[aboprs]-|p-)[a-zA-Z0-9-]{16,}/,
};

const files = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean);
for (const path of files) {
  if (path === 'scripts/check-publication.mjs' || !lstatSync(path).isFile()) continue;
  const contents = readFileSync(path, 'utf8');
  for (const [name, pattern] of Object.entries(patterns)) {
    if (pattern.test(contents)) {
      process.stderr.write(`${path}: ${name}\n`);
      process.exitCode = 1;
    }
  }
}
if (!process.exitCode) process.stdout.write('publication check: clean\n');

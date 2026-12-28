import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const identity = { GIT_AUTHOR_NAME: 'seed', GIT_AUTHOR_EMAIL: 'seed@example.invalid', GIT_COMMITTER_NAME: 'seed',
  GIT_COMMITTER_EMAIL: 'seed@example.invalid' };

export const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...identity } }).trim();

export function wikiRepo(folder: string, bare: string) {
  git(folder, 'init', '-q', '--bare', '-b', 'main', bare);
  git(folder, 'clone', '-q', bare, 'wiki');
  const repo = join(folder, 'wiki');
  writeFileSync(join(repo, 'index.md'), 'seed\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'Seed');
  git(repo, 'push', '-q', 'origin', 'HEAD:main');
  git(repo, 'branch', '-q', '--set-upstream-to', 'origin/main');
  // A stand-in for gitleaks: a finding when the text contains LEAK, a failure to run when it contains BROKEN.
  mkdirSync(join(folder, 'bin'));
  writeFileSync(join(folder, 'bin', 'gitleaks'), '#!/bin/sh\ncode=1; prev=\nfor a; do [ "$prev" = --exit-code ] && code=$a; prev=$a; done\n'
    + 'text=$(cat)\ncase "$text" in *BROKEN*) exit 1;; *LEAK*) exit "$code";; esac\nexit 0\n');
  chmodSync(join(folder, 'bin', 'gitleaks'), 0o755);
  return repo;
}

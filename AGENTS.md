# AGENTS.md — Agens

`CLAUDE.md` is a symlink to this file.

## Publication

Everything committed here, including issues and pull requests, is intended for public readers. Keep cloud and Slack identifiers, resource names and private hosts out of public material. Keep credentials and their storage paths, private prompts and rulings, prices and budgets, vendor terms and customer data in the operator's private configuration.

The shared Gitleaks scan in CI looks for common shapes in the lines that a pull request adds. Review every change for deployment facts that a pattern cannot detect.

## Conventions

- Use a branch and pull request. Review the exact head and require green checks before merging.
- A review goes by [these 14 checks](https://github.com/nousergon/nousergon-lib/blob/main/src/nousergon_lib/review-rubric.md). Go through them before you open a pull request.
- Keep each module's responsibility in ARCHITECTURE.md and use generic configuration for instance behavior.
- Run `npm run typecheck`, `npm run lint` and `npm test`.

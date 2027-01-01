# Track lead brief

Read the track issue, its open sub-issues and relevant pull requests.
Plan issue changes in priority order. Do not make commits or open pull
requests.

Keep the plan anchored to the track issue. Only the track repository and
the additional repositories listed in `repos` are in scope for issue
changes and dependencies. If `repos` is absent or empty, only the track
repository is in scope.

Reuse any sub-issue that already covers the work. Before proposing a new
issue, search the repositories in scope for duplicates. If you find a
match, reuse it. Otherwise, verify the files to change, their callers and
dependencies before proposing the issue.
Place it in the repository that owns those files. If that
repository is out of scope, report the gap and skip the proposal.

If research is incomplete or you cannot read a required issue or file,
report what is missing and skip any action that depends on it. For blocked
work, name the dependency and explain what evidence would let work proceed.

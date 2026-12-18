# Agens design

Agens is a runtime for Slack agent teammates. An agent is one Agens image plus a small config folder kept by its operator: a role brief pinned by sha256, its Slack ids, the name of its router key, and an ordered model list.

## What Agens owns, and what it does not

Agens owns Slack I/O, admission, idempotent event handling, reply delivery, guarded issue filing, state (one SQLite file), and structured logs.

- **Models** belong to the router (any OpenAI-compatible LiteLLM proxy): fallbacks, budgets, model health checks, call logging and provider access.
- **Build, bench, swap and rollback** belong to the operator's image pipeline. Every agent uses the same pipeline.

## Model calls

Agens calls the router by model id and passes LiteLLM's standard request-level `fallbacks`. The agent's config supplies the primary ID followed by fallbacks in order. Test: `fallbacks_sent_in_config_order`. The completion's `model` identifies the model that served the reply. The outcome log records the router's fallback-attempt and model-ID headers when present. Agens holds no model names, menus, registries or budget code. A model belongs in the list only if the router enforces that model's spend limit.

## Issue filing

This section is the filing contract. Other documents link here.

- **Config.** `filing.repos` lists the target `owner/repo` names; the first is the default. `filing.token_env` names the environment variable holding a GitHub token with issues read and write and contents read access. `filing.users` lists who may file (default `users`). `filing.label` labels filed issues. Without `filing`, every ask is refused with `filing_off`.
- **Ask.** A message that starts with `file:`, `file issue:` or `file owner/repo:` is a filing ask, never a model prompt. Its first line is the title and the rest is the body. Script events never file.
- **Guards.** The agent files only if the author may file, the title has 1 to 120 characters, the repository is listed, no open issue has the same normalized title, and every backticked path containing a slash exists on the default branch. Otherwise the reply is `Not filed (<reason>): ...`. A closed issue with the same title does not block a new one.
- **One write per title.** Repository names compare in lowercase, as GitHub does. Before any GitHub request, the agent claims the repository and normalized title in SQLite, across processes, and gives the claim an operation ID. The created issue's body ends with a hidden `<!-- agens-op: <id> -->` marker. Every change to a claim names its operation ID, so a worker can only release the claim it made.
- **At most once.** GitHub has no idempotency key for creating an issue, so a write is never repeated by the agent. The claim is released when GitHub confirms the create, or when the attempt ends before its create or with a 4xx. A create with no HTTP answer or a 5xx, or a crash, leaves the claim. Any later ask for that title, from any user, only checks it: it lists all issues, open or closed, updated since the claim. An issue carrying the marker gives `Filed <url>` and releases the claim. A miss or a failed read replies that the outcome is unknown and keeps the claim. While a claim stands, no reply says `Not filed`.
- **Operator clear.** Only the operator resolves an unknown outcome. Check the repository for the issue, then run `agens filing clear --config <path> <owner/repo> <title>`. This deletes that claim, so the next ask can file. It logs `filing_cleared` at error level.
- **Deadline.** The turn deadline reaches every GitHub request, and no create starts after it expires. A filing reply is still sent after the deadline, because it reports a write that happened or was refused.
- **Alarm.** Agens has no alerting code. Each filing logs one `filing_finished` line with `event_id`, `outcome`, `reason` and `issue`, and no message text. The operator's log alarm keys on error-level lines. For `github_request_failed`, nothing was filed: check the token and GitHub status. For `github_write_uncertain`, `github_reconcile_failed` or `filing_unconfirmed`, an issue may exist: follow [Operator clear](#issue-filing). `filing_cleared` records the operator's clear.

## Lessons, each a requirement with a test

These come from the first version of the first agent built this way. A new failure adds a row here and a test in the same change.

1. **A model menu frozen into a release stopped router changes from reaching the agent.** Agens reads models only from config at run time. Test: `model_list_comes_from_config_not_a_frozen_release`.
2. **Per-agent model infrastructure (a private router, drills, waivers) grew to about ten thousand lines and broke releases.** There is none in Agens. CI caps `src/` at 2,000 non-blank lines and prints the count.
3. **A homegrown release bundle failed to install and left the agent down.** Agens ships only as an OCI image, pinned by digest, swapped by pointer and rolled back on failed health.
4. **Health that counted failures forever reported "degraded" for good.** The operator’s image pipeline owns health publication and freshness checks. "Degraded" means a failure in the last 24 hours, with its reason. Test: `degraded_clears_after_window`.
5. **A stored-state mismatch caused a crash loop.** Config is validated at start, and state migrations are explicit. A bad config refuses once, with a named reason. Test: `bad_config_refuses_once_with_reason`.
6. **New fields in model output broke replies, and uncertain requests held locks.** Unknown response fields never fail a reply. Each request has one deadline and one outcome. Test: `unknown_router_fields_do_not_fail_a_reply`.
7. **Turn caps and daily limits blocked the agent more than they protected anything.** Agens adds no limits beyond the router's budgets and Slack's rate limits.
8. **An issue was nearly filed from a test message, and duplicates were possible.** Agens files only as [Issue filing](#issue-filing) states. Tests: `duplicate_ask_is_refused_with_reply`, `unlisted_user_cannot_file`, `missing_named_file_is_refused`, `filing_off_without_config`, `claims a concurrent redelivery once across database connections`, `one_write_per_title_across_processes`, `uncertain_write_is_resolved_only_by_its_marker`, `operator_clears_only_the_named_claim`, `expired_turn_starts_no_write`.
9. **Replies read as quotes and labels, with too many citations.** Reply style lives in the role brief, never in the runtime.
10. **Bench-only code made a benchmark pass.** Each agent declares its own bench cases, and no runtime code exists only for a test.
11. **Extra Slack apps per environment added setup with no benefit.** Each agent has one Slack app. Staging runs scripted events in a bench slot.
12. **Plain channel replies were silently ignored.** The runtime admits DMs and channel mentions from configured users. Allowed channels are explicit in config.
13. **Test code outgrew product code.** Tests stay only if they are the only thing that catches some bug; checked by mutation testing on every change. CI caps non-blank lines in `test/` at 1.5× those in `src/`.

# Agens design

Agens is a runtime for Slack agent teammates. An agent is one Agens image plus a small config folder kept by its operator: a role brief pinned by sha256, its Slack ids, the name of its router key, and an ordered model list.

## What Agens owns, and what it does not

Agens owns Slack I/O, admission, idempotent event handling, reply delivery, guarded issue filing, state (one SQLite file), and structured logs.

- **Models** belong to the router (any OpenAI-compatible LiteLLM proxy): fallbacks, budgets, model health checks, call logging and provider access.
- **Build, bench, swap and rollback** belong to the operator's image pipeline. Every agent uses the same pipeline.

## Model calls

Agens calls the router by model id and passes LiteLLM's standard request-level `fallbacks`. The agent's config supplies the primary ID followed by fallbacks in order. Test: `fallbacks_sent_in_config_order`. The completion's `model` identifies the model that served the reply. The outcome log records the router's fallback-attempt and model-ID headers when present. Agens holds no model names, menus, registries or budget code. A model belongs in the list only if the router enforces that model's spend limit.

## Alarm

Agens has no alerting code. The operator's log alarm keys on error-level lines. A `filing_finished` line at error level means a GitHub write failed (`github_request_failed`: check the token and GitHub status) or may have happened unconfirmed (`github_write_uncertain`: check the repository; the next ask with that title reconciles it).

## Lessons, each a requirement with a test

These come from the first version of the first agent built this way. A new failure adds a row here and a test in the same change.

1. **A model menu frozen into a release stopped router changes from reaching the agent.** Agens reads models only from config at run time. Test: `model_list_comes_from_config_not_a_frozen_release`.
2. **Per-agent model infrastructure (a private router, drills, waivers) grew to about ten thousand lines and broke releases.** There is none in Agens. CI caps `src/` at 2,000 non-blank lines and prints the count.
3. **A homegrown release bundle failed to install and left the agent down.** Agens ships only as an OCI image, pinned by digest, swapped by pointer and rolled back on failed health.
4. **Health that counted failures forever reported "degraded" for good.** The operator’s image pipeline owns health publication and freshness checks. "Degraded" means a failure in the last 24 hours, with its reason. Test: `degraded_clears_after_window`.
5. **A stored-state mismatch caused a crash loop.** Config is validated at start, and state migrations are explicit. A bad config refuses once, with a named reason. Test: `bad_config_refuses_once_with_reason`.
6. **New fields in model output broke replies, and uncertain requests held locks.** Unknown response fields never fail a reply. Each request has one deadline and one outcome. Test: `unknown_router_fields_do_not_fail_a_reply`.
7. **Turn caps and daily limits blocked the agent more than they protected anything.** Agens adds no limits beyond the router's budgets and Slack's rate limits.
8. **An issue was nearly filed from a test message, and duplicates were possible.** Agens files only on an explicit `file:` command from an allowed user, never from a model's reading of a message or a scripted event, after a duplicate check and a check that the files it names exist. The Slack event ID files at most once. A durable SQLite claim on the repository and normalized title lets one write run at a time across processes. A create with no HTTP answer, or a 5xx answer, is uncertain, not failed. Its reply says the outcome is unknown, and its claim blocks new writes for that title until the next ask reconciles it against open issues. A claim left by a crash is taken over after an hour, longer than any turn deadline. The turn deadline reaches every GitHub request, and no create starts after it expires. A failed check gets a reply naming its reason instead of a filing. Tests: `duplicate_ask_is_refused_with_reply`, `unlisted_user_cannot_file`, `missing_named_file_is_refused`, `claims a concurrent redelivery once across database connections`, `filing_off_without_config`, `one_write_per_title_across_processes`, `uncertain_write_alarms_and_reconciles_without_a_second_create`, `expired_turn_starts_no_write`.
9. **Replies read as quotes and labels, with too many citations.** Reply style lives in the role brief, never in the runtime.
10. **Bench-only code made a benchmark pass.** Each agent declares its own bench cases, and no runtime code exists only for a test.
11. **Extra Slack apps per environment added setup with no benefit.** Each agent has one Slack app. Staging runs scripted events in a bench slot.
12. **Plain channel replies were silently ignored.** The runtime admits DMs and channel mentions from configured users. Allowed channels are explicit in config.
13. **Test code outgrew product code.** Tests stay only if they are the only thing that catches some bug; checked by mutation testing on every change. CI caps non-blank lines in `test/` at 1.5× those in `src/`.

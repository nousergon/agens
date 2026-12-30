# Agens design

Agens is a runtime for Slack agent teammates. An agent is one Agens image plus a small config folder kept by its operator: a role brief pinned by sha256, its Slack ids, the name of its router key, and an ordered model list.

## What Agens owns, and what it does not

Agens owns Slack I/O, admission, idempotent event handling, reply delivery, state (one SQLite file), and structured logs.

- **Models** belong to the router (any OpenAI-compatible LiteLLM proxy): budgets, model health checks, call logging and provider access.
- **Build, bench, swap and rollback** belong to the operator's image pipeline. Every agent uses the same pipeline.

## Model calls

Agens walks its own chain: the pick, then `router.models` in order, one model per request, with no LiteLLM `fallbacks` field, because a plan model answers only to the `krepis-agent` connector and the router never swaps models (decision 0030). A limit, credit, availability, sign-in or setup failure moves to the next model; an invalid request stops. When a later model answers, the reply names it and why. Tests: `setup_failure_moves_to_next_model`, `invalid_request_stops`, `fallback_reply_says_which_model_answered`. The completion's `model` identifies the model that served the reply. The outcome log records the router's fallback-attempt and model-ID headers when present. Agens holds no model names, registries or budget code. A model belongs in the list only if the router enforces that model's spend limit.

## Model picker

An operator changes the model from Slack with no config edit or redeploy. With `model_picker` set, the App Home tab shows the conversation model and its source, the scheduled-work model, their versions and the last pick. The dropdown shows the router's display names with versions in grey. If no row has a description, it lists ids, logs `model_names_missing` once when names go missing, and logs `model_names_present` once when they return; the health file carries the same state as `model.names`. The list is read when the tab opens and on each health beat, a failed read keeps the last good list, and while no list has been read the tab says so and shows no dropdown. Slack caps a dropdown at 100 options with labels of at most 75 characters and values of at most 150, so models past these limits are counted in the tab as not shown. A picker requires `health_path`, since the health beat is what refreshes the list. A pick is accepted only from this workspace and app, from a listed chooser, and for a model in the current list; anything else is logged as `model_pick_refused` with a reason and changes nothing. The pick is one row in the state database, so it survives a restart. Each request reads it once: the chain is the pick followed by the rest of `router.models`. Reading a stored pick missing from the shown options clears it, logs `model_pick_cleared` with the old id and restores config order. While the list is unknown the pick waits. The router enforces what this key may call and spend, so the picker adds no spending filter of its own. Picker payloads never enter the reply runtime. Tests: `test/model-picker.test.ts`, `the next request starts with the picked model and sends one name`, `a pick the router no longer lists falls back to config order`, `the picker requests names for this key and keeps the last good list`.

## Bash tool

An agent may have one tool, `bash`, run by Anthropic's sandbox-runtime: no network but its allow-listed hosts, through the runtime's own default-deny proxy in the agent process, a read-only root, one persistent workdir, and an environment holding only the credentials its config names. Text a command prints is untrusted and goes only back to the model. Each call logs its exit code, duration and truncation, never the command or its output. `agens eval` runs a fixed question set through the same loop for each model, so an operator can see which models use bash well. Tests: `test/bash.test.ts`, `output containing instructions does not cause any send other than the thread reply, nor any call outside the sandbox`.

## Lessons, each a requirement with a test

These come from the first version of the first agent built this way. A new failure adds a row here and a test in the same change.

1. **A model menu frozen into a release stopped router changes from reaching the agent.** Agens reads models only from config at run time. Test: `model_list_comes_from_config_not_a_frozen_release`.
2. **Per-agent model infrastructure (a private router, drills, waivers) grew to about ten thousand lines and broke releases.** There is none in Agens.
3. **A homegrown release bundle failed to install and left the agent down.** Agens ships only as an OCI image, pinned by digest, swapped by pointer and rolled back on failed health.
4. **Health that counted failures forever reported "degraded" for good.** The operator’s image pipeline owns health publication and freshness checks. "Degraded" means a failure in the last 24 hours, with its reason. Test: `degraded_clears_after_window`.
5. **A stored-state mismatch caused a crash loop.** Config is validated at start, and state migrations are explicit. A bad config refuses once, with a named reason. Test: `bad_config_refuses_once_with_reason`.
6. **New fields in model output broke replies, and uncertain requests held locks.** Unknown response fields never fail a reply. Each request has one deadline and one outcome. Test: `unknown_router_fields_do_not_fail_a_reply`.
7. **Turn caps and daily limits blocked the agent more than they protected anything.** Agens adds no limit that steers how much the agent works; the router's budgets bound spend, and Slack's rate limits bound sends. The bash tool's limits are a different kind: runaway backstops against a command or a model loop that never ends (`max_steps` default 20 requests a reply, `timeout_s` default 60, `memory_mb` default 2048, 16 KiB of output a stream). Each is set wide so a normal reply never reaches it, and each hit is recorded by its own field or code (`tool_step_limit`, `timed_out`, `truncated`). Test: `a model that keeps calling bash stops at max_steps with tool_step_limit and no reply`.
8. **An issue was nearly filed from a test message, and duplicates were possible.** A write runs only after an approver taps Approve on a card that shows its exact content, and at most once; see the README's Approved actions. Tests: `test/approve.test.ts` and `test/act.test.ts`.
9. **Replies read as quotes and labels, with too many citations.** Reply style lives in the role brief, never in the runtime.
10. **Bench-only code made a benchmark pass.** Each agent declares its own bench cases, and no runtime code exists only for a test.
11. **Extra Slack apps per environment added setup with no benefit.** Each agent has one Slack app. Staging runs scripted events in a bench slot.
12. **Plain channel replies were silently ignored.** The runtime admits DMs and channel mentions from configured users. Allowed channels are explicit in config.
13. **Test code outgrew product code.** Tests stay only if they are the only thing that catches some bug; checked by mutation testing every night.

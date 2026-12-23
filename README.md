# Agens

Agens runs a Slack teammate from a pinned role brief and a single OpenAI-compatible model group. It responds to allowed direct messages and channel mentions in threads. It records each event's outcome in SQLite and emits structured logs without message text or credentials.

## Try it locally

Install Node.js 24 and run `npm ci && npm run build`. Start the fake router in one terminal.

```sh
node examples/fake-router.mjs
```

From the same project directory in a second terminal, create a synthetic role, config and event. These files live under the ignored `local/` directory.

```sh
mkdir -p local
printf '%s\n' 'You are a friendly workspace assistant.' > local/role.md
node --input-type=module <<'JS'
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

const role = 'local/role.md';
const config = {
  workspace: 'TEXAMPLE', app: 'AEXAMPLE', bot_user: 'UBOT',
  users: ['UREADER'], channels: ['CEXAMPLE'], state_path: 'local/state.db',
  context_path: role,
  context_sha256: createHash('sha256').update(readFileSync(role)).digest('hex'),
  router: { base_url: 'http://127.0.0.1:8787/v1', key_env: 'EXAMPLE_ROUTER_KEY', models: ['example-model'] },
};
writeFileSync('local/config.json', JSON.stringify(config));
writeFileSync('local/events.json', JSON.stringify([{ event_id: 'example-1', kind: 'dm', text: 'Hello!' }]));
JS
EXAMPLE_ROUTER_KEY=demo node dist/cli.js script --config local/config.json \
  --events local/events.json --outbox local/outbox.jsonl --results local/results.json --deadline-seconds 20
cat local/results.json
```

Use a fresh database and outbox to repeat the script with the same event IDs. Each result records `event_id`, `kind`, `status`, `reply`, `seconds`, `served` and `error`. Possible statuses are `delivered`, `failed`, `cancelled`, `delivery_unknown` and `unfinished`. Script mode reads the router key and runs without Slack credentials.

## Run in Slack

Enable Socket Mode in your Slack app. Subscribe to `message.im` and `app_mention` and grant the bot the corresponding read scopes and `chat:write`. Supply the bot token and the app-level token through the configured environment variables. Invite the bot to each allowed channel. To let listed users pick the model from the agent's App Home tab, set `model_picker` and switch on three app settings: the Home tab (App Home), Interactivity (it runs over Socket Mode, so no request URL), and the `app_home_opened` bot event. No new OAuth scopes are needed. To use `thread_history`, also grant the bot `channels:history` (public channels), `groups:history` (private channels) and `im:history` (direct messages), then reinstall the app to the workspace so the token carries them. Run `node dist/cli.js serve --config /path/to/config.json`.

| Config field | Value |
| --- | --- |
| `workspace`, `app`, `bot_user` | Slack workspace, app and bot user IDs. |
| `users`, `channels` | Allowed user IDs and channel IDs. Supply at least one user. Channel IDs restrict channel mentions. |
| `context_path`, `context_sha256` | Role brief path and SHA-256 of the exact file. |
| `policy_context_path`, `policy_context_sha256` | Optional pinned policy file and SHA-256. Supply both to prepend it to the role. |
| `state_path` | Writable SQLite database path. Keep this across restarts. |
| `*_env` credentials | Each names an environment variable. When `NAME_FILE` is set, the value is read from that file instead (the Docker secrets convention), so it can live on a tmpfs rather than in the environment. |
| `health_path` | Optional. In serve mode, a JSON file replaced every 20 seconds with `updated` (epoch seconds), `connected` (Socket Mode), `inference_available` (the router lists models for this key; the same read refreshes the picker list), `jobs` (`delivered`; `failed` counts refused, undelivered and timed-out replies; scheduled posts are not counted, their command's exit status is their signal) and `model` (`active` and its `source`, `pick` or `config`). A supervisor treats a stale file as down. |
| `router.base_url`, `router.key_env`, `router.models` | OpenAI-compatible API base URL, environment variable with the instance key, and ordered model IDs. Supply at least one ID. Subsequent IDs are sent as LiteLLM fallbacks. Use HTTPS for remote routers. |
| `model_picker` | Optional `{choosers, hide}`. Each chooser must be in `users`, and `health_path` must be set, because the health beat keeps the list fresh. The App Home dropdown lists the models the router returns for this key (`GET /models`), less any id that a `hide` pattern (a regular expression matched against the whole id) matches; the list is re-read when the tab opens and when health beats. A chooser's pick is stored in the database and leads the next request's chain, with `router.models` as fallbacks. A pick the router no longer lists is ignored. |
| `slack.bot_token_env`, `slack.app_token_env` | Token environment variable names for Socket Mode. |
| `jobs` | Optional. Scheduled posts, keyed by a name matching `^[a-z][a-z0-9-]*$`. Each is `{channel, prompt_path, prompt_sha256}`: the channel must be in `channels`, and the prompt is pinned like the role brief. See [Scheduled posts](#scheduled-posts). |
| `thread_history.max_messages`, `thread_history.max_chars` | Optional. When set, a reply inside a thread also sends the thread's earlier messages to the model: those from this bot as assistant turns and those from allowed users as user turns. Messages from anyone else are never sent. The newest messages are kept within at most `max_messages` (1–200) and `max_chars` (1000–200000, counting only the earlier messages; the current message is limited separately to 20,000 bytes when it is admitted). When absent, only the current message is sent and Slack history is never read. A thread longer than 1,000 replies (5 pages of 200) cannot be read in full. If the thread cannot be read, the event fails with `thread_history_failed` and no reply is sent. Needs the history scopes above. |
| `bash` | Optional. Gives the model one `bash` tool that runs in a sandbox; see [Bash tool](#bash-tool). `workdir` (absolute) is the one writable directory and persists between calls; `timeout_s` (1–600, default 60) and `memory_mb` (64–65536, default 2048) bound each call; `max_steps` (1–50, default 20) bounds model requests per reply; `allow_hosts` lists the hostnames (`*.` wildcards allowed) the sandbox may reach on port 443, default none; `env` maps a variable name inside the sandbox to the credential variable that supplies it (resolved like `*_env`, on every call); `read_paths` are the readable paths besides the workdir; the default is `/usr` and, from `/etc`, only `ssl`, `ca-certificates`, `resolv.conf`, `nsswitch.conf`, `hosts`, `passwd`, `group` and `alternatives`. When absent, each reply is one model request with no tools. |
| `approvals` | Optional. Writes outside Slack, each behind an Approve card. `approvers` (each in `users`), `repos` (the allowed `owner/name` targets, matched exactly), `outbox_path` (the proposal directory), `expire_minutes` (1–10080), `github_token_file` (the file holding the write token, read only by `agens act`) and `github_api_url` (default `https://api.github.com`). `unattended` is optional and off unless `enabled` is true: `{enabled, inboxes: [{repo, number}], max_per_hour (default 30), tag, attribution}`. See [Approved actions](#approved-actions). |

Relative file paths resolve from the process's working directory.

### Scheduled posts

The agent posts unasked when an operator's scheduler runs the one-shot job command. Agens holds no schedule.

```sh
node dist/cli.js job --config /path/to/config.json --job weekly-report --run-id 2026-12-23
```

The command sends the job's pinned prompt as the only user turn, with the role as the system prompt, through the same router and `router.models` chain. An App Home pick is not applied: the command does not read the router's model list. It posts the reply as a new top-level message in the job's channel, as plain text escaped like a reply. `--run-id` (1–128 of `A-Za-z0-9:._-`) makes a run post at most once per run ID: the database records `job:<name>:<run-id>`. A rerun with the same ID after a delivered post returns the recorded result and posts nothing. A rerun after a `failed` run, which always fails before any send, tries again. A crash during the send leaves `delivery_unknown`, and a run left `unfinished` by a stopped process stays so; neither is retried, so a retry never posts twice.

Before the model call the command reads the channel's members and refuses with `job_channel_not_private` unless every member is the bot or listed in `users`, and the bot is listed. A failed read is a refusal too. This checks who has joined, not who can read: any member of the workspace can open a public channel, so use a private channel when the report is private. An unknown job, a bad run ID or a prompt that does not match its pin is refused before anything is recorded. The command exits 0 when the post is delivered, now or by an earlier run with the same ID, and 1 otherwise. It logs `job_started` and `job_finished` (`job`, `run_id`, `status`, `error`, `seconds`, `served`), or `claim_held` for a rerun, without prompt or reply text.

It needs the bot token only, plus the `chat:write` scope and, for `conversations.members`, the read scope of the channel's type: `channels:read` (public), `groups:read` (private), `mpim:read` (group DM) or `im:read` (DM). Reinstall the app after adding scopes, and invite the bot to the channel. Use the same `state_path` as the serving instance, or a separate one; SQLite claims are safe across processes.

An example systemd pair. The run ID is the UTC date, so a retry or a second start on the same day posts once.

```ini
# agens-weekly-report.service
[Unit]
Description=Agens weekly report
OnFailure=notify-operator@%n.service

[Service]
Type=oneshot
User=agens
WorkingDirectory=/opt/agens
EnvironmentFile=/etc/agens/env
ExecStart=/bin/sh -c 'exec node dist/cli.js job --config /etc/agens/config.json --job weekly-report --run-id "$(date -u +%%Y-%%m-%%d)"'

# agens-weekly-report.timer
[Unit]
Description=Run the Agens weekly report

[Timer]
OnCalendar=Mon *-*-* 09:00:00 UTC
Persistent=true

[Install]
WantedBy=timers.target
```

### Approved actions

An agent changes nothing outside Slack until an approver taps Approve on a card that shows the exact content. The pattern is maker-checker (two-person) approval: the model proposes, a listed person decides, and a separate program acts.

- **Proposal.** The model writes a JSON file into its conversation's directory under `outbox_path` (`proposalDir` in `src/proposal.ts`), so a sandbox can propose without any credential. The bash tool can write there only when `outbox_path` lies inside `bash.workdir`; telling the model its directory is not wired yet. After each admitted event the serving process reads each `*.json` file in that directory and validates it against a closed schema. It removes a file only after its proposal is stored in the database, or after its refusal reply is posted. The kinds are `github_issue_comment {repo, number, body}`, `github_pr_comment {repo, number, body}` and `github_issue_create {repo, title, body, labels?}`, and `repo` must be in `approvals.repos`. A malformed file, an unlisted repo, a file over 64 KiB, anything other than a regular file, or a proposal whose card would break Block Kit's limits (`proposal_too_large_for_card`: 50 blocks, 3,000 characters a section) is refused with a reply in the thread. Cards are posted from stored rows. Every intake, the serving process's start, and a pass every 60 seconds post any card still missing, with or without new messages; after a failed pass the wait doubles, up to 15 minutes. So a failed Slack call (`card_post_failed`) loses no proposal, and a card still missing 10 minutes after its proposal was stored is logged at error level as `card_missing` with reason `card_not_posted` on each failed try, for the operator's log alert. Reply text and tool output are never read as proposals.
- **Card.** Each proposal is stored in the state database with its SHA-256, and its content is frozen by a trigger. The card is a Block Kit message in the thread that shows the kind, repo, number or title, one label per line and the whole body in plain-text sections. They are escaped as Slack's text objects require, and Slack decodes the escapes for display, so the card shows exactly the text that will be posted. The card also shows the proposal id, hash and expiry. Its Approve and Reject buttons carry only the proposal id. A click arrives as a `block_actions` interaction over Socket Mode. It counts only from an approver, in this workspace and app, on the card the runtime posted, while the proposal is pending and unexpired. Anything else is refused and logged as `proposal_click_refused` with a reason. A decision is a conditional update, so a second click changes nothing. The card is then re-rendered from the stored row.
- **Executor.** `node dist/cli.js act --config /path/to/config.json` is a one-shot command for the operator's scheduler or a path unit on the database. It is the only command that reads `github_token_file`. `serve`, `script` and `job` refuse to start with `write_token_readable` while their own user can read that file, because a process that calls the model, and any sandbox it starts as the same user, must never be able to read the write token. So run `act` as a different user that owns the file with mode `0400`, or in a separate container without the file; a root process can read every file and is always refused. Before claiming, it checks the config again: an approved proposal whose repo is no longer in `repos`, or an unattended one whose inbox is no longer listed or whose `unattended` is off, is refused unsent as `repo_not_allowed` or `unattended_not_allowed`. For a comment it then reads the number (`GET /repos/{repo}/issues/{number}`, whose `pull_request` key marks a pull request) and refuses unsent with `target_type_mismatch` or `target_not_found`; if that read fails (`target_check_failed`), the proposal stays approved for the next run. Each run expires undecided proposals past their time, then performs each approved proposal at most once. The proposal id is the idempotency key: the row is claimed as `delivery_unknown` before the request (the transactional outbox pattern, with at-most-once execution), so a crash mid-send is never retried. A GitHub 4xx is recorded as `failed` (nothing written). Any other failure is recorded as `delivery_unknown` and left for a person to check, because GitHub's API takes no idempotency key. The card then shows the link or the fixed error code. The command exits 1 when any action or card update did not succeed.
- **Unattended track inboxes.** With `unattended.enabled`, a `github_pr_comment` to a listed `{repo, number}` is approved without a tap, and its card says so. The executor prepends `<tag> <proposal id> · hash <sha256> · <attribution>` to its body. More than `max_per_hour` in an hour logs `backstop_hit` and the proposal waits for a tap instead. Every other proposal always waits for a tap.
- **Logs.** `proposal_offered`, `proposal_decided`, `proposal_click_refused`, `proposal_refused`, `card_post_failed`, `card_missing`, `proposal_expired`, `action_refused`, `target_check_failed`, `action_finished` and `card_update_failed` carry the proposal id, kind, repo and outcome, never body text.

The Slack app needs Interactivity switched on (over Socket Mode, so no request URL) and `chat:write`; no new scopes. The executor needs the bot token for `chat.update`, plus the write token: a GitHub App installation token or a fine-grained token with Issues (and, for PR comments, Pull requests) write on the listed repos only.

The database and outbox contain reply text. Keep them in an operator-controlled directory.

## Bash tool

With `bash` set, the model has one tool, `bash`, for event replies and scheduled posts alike, which runs a script in a sandbox and gets back its exit code, stdout and stderr (each cut at 16 KiB and marked `truncated`; only that prefix is kept, in one buffer per stream, and the rest is read and dropped), and whether it timed out.

- **Isolation.** Each call runs under [Anthropic's sandbox-runtime](https://github.com/anthropics/sandbox-runtime) (`@anthropic-ai/sandbox-runtime`): bubblewrap user, PID, mount and network namespaces, a seccomp filter, and a fresh `/proc`, so the command cannot see or signal the agent process. The root filesystem is read-only. Only `read_paths`, the workdir, the sandbox's own helper and fresh `/proc` and `/dev` are readable; every other top-level directory is an empty scratch cover that is discarded after the call. The workdir is the only place a write persists. Each call has `timeout_s`, and `memory_mb` caps each process's address space (`ulimit -v`), not the call's total; a timeout or the event's deadline kills the whole sandbox. Nothing in the sandbox limits the number of processes. The container's memory and process limits (for example Quadlet `MemoryMax=` and `PidsLimit=`, or systemd `TasksMax=`) are the real backstop against a fork or memory bomb. `ulimit -u` is not set: whether the kernel enforces it inside the per-call user namespace was not verified (the development kernel ignored it), so it would be an unproven guard. The workdir is shared by all calls, including concurrent ones from different events. That is deliberate: every call of one agent runs with the same role, allow-list and credentials, so one event's files give another nothing it could not fetch itself. Run separate agents where events must not see each other's files.
- **Network.** None by default: the sandbox's network namespace holds only loopback. The sandbox's `HTTPS_PROXY` is the runtime's proxy, running in the agent process, and it is the only way out. It admits only `allow_hosts`, on port 443 only, and dials them directly, after refusing any name that resolves to loopback, link-local (including instance metadata), the host's own addresses or a private range (`10/8`, `172.16/12`, `192.168/16`, `100.64/10`, `fc00::/7`). Each refused connection is logged as `egress_refused` with the call's `event_id` (or `job:<name>:<run id>`) and the rule that refused it (`allow_list` or `resolved_address`), never the host or port the command asked for. The runtime checks no resolved address on a connection it forwards to another proxy, so an agent whose environment sets `HTTPS_PROXY` or `HTTP_PROXY` (either case) is refused at start with `bash_proxy_set`. No other egress proxy is needed or used.
- **Credentials.** The sandbox's environment is built from scratch: `PATH`, `HOME`, `LANG`, the proxy settings, and the `env` entries, nothing else. A config whose `env` names the router key or a Slack token is refused. Every file named by a `*_FILE` variable, the config file, the role files, each job's prompt file, the directories that hold the config, role and prompt files, the database and the health file are hidden even under a `read_paths` entry. Pass only short-lived, read-only tokens. The only writes that leave the sandbox are the requests it makes to `allow_hosts` over HTTPS, which can carry any data the sandbox can read, and what the model puts in the reply. A token passed in `env` can do whatever its scopes allow at those hosts, so give it no write scope.
- **Untrusted output.** What a command prints goes back to the model and nowhere else. It cannot add a tool, a host or a destination: the only thing the agent sends is the reply to the event's thread.
- **Logs.** Each call logs one `tool_call` line with the event, `exit`, `ms`, `truncated` and `outcome` (`ok`, `failed`, `timeout` or `error`), never the command or its output.
- **Limits.** `timeout_s`, `memory_mb`, the output cap and `max_steps` are runaway backstops, set wide. A reply whose last allowed request still asks for a tool fails with `tool_step_limit`.
- **Start.** The sandbox runs `true` once when the agent starts. If bubblewrap, socat or ripgrep is missing, or the host refuses the namespaces, the start is refused with `bash_sandbox_unavailable`. With `allow_hosts` set, it also checks that the proxy answers, and refuses the start (`bash_sandbox_unavailable`, step `proxy`) when it does not. Each refused start logs the step and a fixed cause, never a path. The image includes them, plus `curl`, `git`, `jq` and `sqlite3` for scripts.

A host filter that drops the agent's loopback TCP, such as systemd `IPAddressDeny=127.0.0.1/32` on its unit, also drops it inside the sandbox's own network namespace: a cgroup's address filter applies to every socket its processes open, in any namespace. The sandbox's clients reach the runtime's proxy over TCP on that loopback, so under such a filter `allow_hosts` cannot work, and the start is refused. Keep the agent away from the host's services with its own network namespace instead (for example Podman's `pasta` network without host-loopback mapping or port forwarding), and deny the host's own addresses there. A `127.0.0.1/32` deny alone also leaves the rest of `127.0.0.0/8` and the host's other addresses open to a service bound to `0.0.0.0`.

Running the image as a rootless Podman container (for example a Quadlet unit) needs one option: `--security-opt unmask=/proc/*` (Quadlet `Unmask=/proc/*`). Podman masks parts of `/proc` with overmounts, and the kernel refuses a fresh `/proc` mount in a nested user namespace while they are there. This was checked with rootless Podman 4.9 and its default seccomp profile on a host without SELinux. Docker's default seccomp profile refuses the namespaces outright.

### Choice of mechanism

| Option | Result |
| --- | --- |
| Anthropic's sandbox-runtime, in the agent's container | **Chosen.** It is the maintained standard for sandboxing an agent's shell (Claude Code uses it) and covers every requirement above: namespaces and seccomp for isolation, a domain and port allow-list proxy that refuses private and local addresses, read and write rules, and a scrubbed environment. It works in a rootless Podman container once `/proc` is unmasked, and needs no second container or socket. It is a 0.0.x research preview, so the version is pinned exactly. |
| A sidecar sandbox container per agent, with an exec server on a shared Unix socket | Rejected. Strong isolation, but it adds a container, an exec protocol and a server of our own to every agent, and the allow-list proxy would still have to be built or run beside it. |
| Podman inside the agent's container | Rejected. Nested Podman needs `/dev/fuse`, sub-UID ranges inside the container and its own storage, and a socket or CLI that can start containers is a far larger power to give the agent process than one namespace sandbox per call. |

### Model check

`node dist/cli.js eval --config CONFIG --questions QUESTIONS --results RESULTS [--models a,b]` asks each question through the same router and bash loop as a Slack reply, once for each model in the router's list for this key (less `model_picker.hide`), or for each listed model, with no fallbacks. It writes a JSON table with one row per model and question: `pass`, `steps`, `seconds` and `error`. It never connects to Slack and never writes the state database. A question has an `id`, the `question` and a `check`: `{"exact": "..."}` (whole reply, trimmed), `{"regex": "..."}`, or `{"json_path": "$.a[0].b", "equals": ...}` (the reply parsed as JSON, then `.key` and `[index]` steps). See [`examples/eval-questions.example.json`](examples/eval-questions.example.json).

## Run the image

Each `vX.Y.Z` tag publishes the image named by `IMAGE` in [the release workflow](.github/workflows/image.yml)'s `env` block. It is signed with Sigstore cosign (keyless) and carries SLSA build provenance. There is no `latest` tag: pin a digest, or resolve a version tag to its digest. Verify both before use, against the identity policy in that `env` block. The commands are in the workflow's header. The image runs as the `node` user and holds no config, role or credentials. Supply them at run time:

| Path in the container | Mount |
| --- | --- |
| `/etc/agent/config.json` | The config file, read-only. The default command is `serve --config /etc/agent/config.json`. |
| `/etc/agent/role/` | The role brief and optional policy file, read-only. Point `context_path` and `policy_context_path` here. |
| `/var/lib/agent/` | A persistent volume writable by `node`. Point `state_path`, `health_path` and `bash.workdir` (a subdirectory) here. |
| Credential files | Read-only files, such as a tmpfs. Set `NAME_FILE` to each file's path for every `*_env` credential. |

Run the container with a read-only root filesystem. `scripts/image-smoke.sh IMAGE` runs an image this way in script and serve mode against the fake router.

Apache-2.0. See [architecture](ARCHITECTURE.md) and [contributing](CONTRIBUTING.md).

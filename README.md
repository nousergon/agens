# Agens

Agens runs a Slack teammate from a pinned role brief and a single OpenAI-compatible model group. It responds to allowed direct messages and channel mentions, and can continue a channel thread without another mention. It records each accepted request's outcome in SQLite and emits structured logs without message text or credentials.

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
  router: { base_url: 'http://127.0.0.1:8787/v1', key_env: 'EXAMPLE_ROUTER_KEY', model: 'example-model' },
};
writeFileSync('local/config.json', JSON.stringify(config));
writeFileSync('local/events.json', JSON.stringify([{ event_id: 'example-1', kind: 'dm', text: 'Hello!' }]));
JS
EXAMPLE_ROUTER_KEY=demo node dist/cli.js script --config local/config.json \
  --events local/events.json --outbox local/outbox.jsonl --results local/results.json --deadline-seconds 20
cat local/results.json
```

The script answers two events at a time, in their order, so that it stays under a router's rate limit. Use a fresh database and outbox to repeat the script with the same event IDs. Each result records `event_id`, `kind`, `status`, `reply`, `seconds`, `served`, `error` and `steps`, the number of model steps the reply took (more than one means it used a tool; `null` when no model answered). For a plan model, which reports no step boundaries over ACP, each run of tool calls with no reply text between them counts as one step. Possible statuses are `delivered`, `failed`, `cancelled`, `delivery_unknown` and `unfinished`. Script mode reads the router key and runs without Slack credentials.

## Run in Slack

Replies use Slack Block Kit for single-line `**bold text**`, Markdown links and bare HTTP or HTTPS addresses. Links inside bold text are bold too. Mentions and text inside backticks stay literal. Slack's `markdown` block would make mentions live. Replies without bold or links and replies over 3,000 characters or 100 text and link elements use escaped plain text with the bold markers removed. When a reply needs a citation, Agens asks the model to turn each source name into an inline Markdown link.

### Slack app

Create the app in Slack from the manifest this command prints:

```sh
node dist/cli.js slack manifest --config /path/to/config.json --name "Example Agent"
```

With `thread_history` set, add `message.channels` and `message.groups` under **Event Subscriptions → Subscribe to bot events** in the Slack app. Without these events, keep mentioning the agent as before. With them, allowed users in allowed channels can reply in a thread without naming anyone. The agent checks the thread before acknowledging. It answers if it was the last bot to post or be named by an allowed user. Slack mentions carry no bot flag. If a named account is neither listed nor identifiable as a person from earlier messages, the agent treats it as a possible other bot. If the reply is for someone else or the agent cannot tell, it posts nothing.

For a reply without a mention, the agent retries a failed thread read after successive waits of 2, 10 and 30 seconds. The waits count toward `reply_deadline_s`. If all four reads fail or the request ends before verification, the agent posts nothing and logs `thread_unread` once with the failure code and number of reads (`tries`). For a DM or explicit mention, a single failed read still prompts a notice.

The manifest enables Socket Mode and adds the events, scopes and settings the config uses; it prints no ids or tokens. Supply the bot token and the app-level token through the configured environment variables. Invite the bot to each allowed channel. After changing `model_picker`, `approvals`, `thread_history`, `leads`, `todo` or `jobs`, print the manifest again and update the app. Run `node dist/cli.js serve --config /path/to/config.json`.

| Config field | Value |
| --- | --- |
| `workspace`, `app`, `bot_user` | Slack workspace, app and bot user IDs. |
| `users`, `channels` | Allowed user IDs and channel IDs. Supply at least one user. Channel IDs restrict channel mentions and thread replies. |
| `context_path`, `context_sha256` | Role brief path and SHA-256 of the exact file. |
| `policy_context_path`, `policy_context_sha256` | Optional pinned policy file and SHA-256. Supply both to prepend it to the role. |
| `state_path` | Writable SQLite database path. Keep this across restarts. |
| `*_env` credentials | Each names an environment variable. When `NAME_FILE` is set, the value is read from that file instead (the Docker secrets convention), so it can live on a tmpfs rather than in the environment. |
| `health_path` | Optional. In serve mode, a JSON file replaced every 20 seconds with `updated` (epoch seconds), `started` (when this process started, epoch seconds, so a stale file tells a restart from a process that stopped beating), `connected` (Socket Mode), `inference_available` (the router lists models for this key; the same read refreshes the picker list), `jobs` (`delivered`; `failed` counts refused, undelivered and timed-out replies; scheduled posts are not counted, their command's exit status is their signal), `model` (`active`, its `source`, `pick` or `config`, and `names`, whether display names are available), `models_setup_failed` (the sorted models whose last call failed for a sign-in or setup reason, until one of their calls answers; `[]` when none), and `slack_scopes_missing` (the sorted bot scopes required by `slack manifest` but not granted, `[]` when all are granted, `null` when the grant could not be read). With `bash.github_app` it also holds `github_limit`, read at most once every five minutes: `limit` and `remaining` of the App installation's hourly GitHub requests, `resets` and `read_at` (UTC, ISO 8601), or `null` when the last read failed. A supervisor alerts on a non-empty list or an unreadable grant and treats a stale file as down. To fix missing scopes, update and reinstall the app from `slack manifest`. |
| `router.base_url`, `router.key_env`, `router.model` | OpenAI-compatible API base URL, environment variable with the instance key, and one model ID. Agens uses this model unless a conversation pick or a lead setting selects another model. When upgrading, replace `router.models` with `router.model` and remove `leads.run.models`. Both old fields are rejected. A failure never switches models. A sign-in or setup failure is logged at error level as `model_setup_failed`, naming the model. Use HTTPS for remote routers. |
| `model_picker` | Optional `{choosers}`. Each chooser must be in `users`, and `health_path` must be set. App Home and the health beat refresh `GET /models` with `anthropic-version: 2023-06-01`. The picker shows each described model by name and payment method, with its current version in grey. If no models have descriptions, it lists the ids. A pick selects the model for conversations and API leads without their own model. Reading a pick missing from the available options clears it. The picker, approvals or API leads enable App Home. Each line shows the agent or API lead model and its source, including who chose it and when. |
| `slack.bot_token_env`, `slack.app_token_env` | Token environment variable names for Socket Mode. |
| `jobs` | Optional. Scheduled posts, keyed by a name matching `^[a-z][a-z0-9-]*$`. Each is `{channel, prompt_path, prompt_sha256}`, with optional `quiet` (the job posts only what a person must read: the reply `NOTHING` posts nothing, its unattended writes get no card, and a GitHub text that would need a tap is refused), `teammates` (user IDs of other agents' bots that may be in the channel too), `on_return` (one of `users`, only with `quiet` and with the agent's `bash`, where it keeps its notes: see [Updates for a return](#updates-for-a-return)), `timeout_s` (10 to 3600, default 120: the whole run's deadline) and `bash` (`allow_hosts`, `env` and `max_steps` added to the agent's own sandbox for this job only; the agent must have `bash`, and the merged settings meet every rule of `bash`). The channel must be in `channels`, and the prompt is pinned like the role brief. With `quiet`, the program tells the model to reply with just `NOTHING` when there is nothing to post and that an empty reply fails the run. The prompt needn’t repeat this. See [Scheduled posts](#scheduled-posts). |
| `wiki` | Optional `{repo_path, inbox_path, prompt_path, prompt_sha256, author, secret_scan_config, notes_bytes}`. `repo_path` is a clone of the shared wiki repository with an upstream branch set; the repository is a config value (examples use `agens-wiki`). This teammate's inbox is `inbox_path/<author>`, where `author` matches `^[a-z][a-z0-9-]*$`. `inbox_path` must resolve, through symlinks, to a path outside `repo_path`, because consolidation removes untracked files from the clone. The consolidation prompt is pinned like a job's. `secret_scan_config` is the path to a gitleaks rules file and is required: an existing `wiki` config must add it before upgrading. The image carries a pinned gitleaks; an install outside it needs `gitleaks` on `PATH`. `notes_bytes` (0–65536, default 8192) caps the teammates' notes message sent with each request; 0 turns sharing off. With `bash`, `inbox_path` and `bash.workdir` must not contain each other. See [Shared wiki](#shared-wiki). |
| `reports.publish_wait_s` | Optional whole number of seconds from 0 to 120, default 0. After saving a report, the tool checks the outbox once a second until `wiki publish-reports` removes the file after pushing. If the wait expires, the model is asked to say beside the link that it opens within the hour. For the rules that the model gets before it writes a report, copy [the example](examples/report-brief.example.md), point `reports.rules_path` at the copy and put its SHA-256 in `reports.rules_sha256`. |
| `reply_deadline_s` | Optional, 60–1800, default 120. How long one Slack request may run. Once the agent determines a request is for it, it adds an `eyes` reaction to the person's message and removes it after posting the reply or a fixed notice. If Slack refuses the reaction while the answer is pending, the agent posts "Got it. I am working on it and will reply here." in the thread. Update and reinstall the app with `reactions:write` from `slack manifest`. Promised follow-ups, jobs and script calls set no reaction. The agent posts a notice when the deadline passes, a model call fails or is refused, a thread is unreadable or the process stops. A request whose reply or notice never reached the person (a killed process, a failed send) is answered once with a fixed notice at the next start or within five minutes, then its reaction is removed. After a day it is dropped with an `orphan_expired` log line. A DM or explicit mention that arrives while the process stops gets the restart notice. Script mode sends no acknowledgement. The step limit and the router's budget bound a request's cost. |
| `thread_history.max_messages`, `thread_history.max_chars` | Optional. When set, a reply inside a thread also sends the thread's earlier messages to the model: those from this bot as assistant turns and those from allowed users as user turns. Messages from anyone else are never sent. The newest messages are kept within at most `max_messages` (1–200) and `max_chars` (1000–200000, counting only the earlier messages; the current message is limited separately to 20,000 bytes when it is admitted). When absent, only the current message is sent and Slack history is never read. A thread longer than 1,000 replies (5 pages of 200) cannot be read in full. If the thread cannot be read for a DM or explicit mention, the event fails with `thread_history_failed` and the person gets a fixed notice saying so. Needs the history scopes `slack manifest` adds. |
| `bash` | Optional. Gives the model one `bash` tool that runs in a sandbox; see [Bash tool](#bash-tool). `workdir` (absolute) is the one writable directory and persists between calls; `timeout_s` (1–600, default 60) and `memory_mb` (64–65536, default 2048) bound each call; `max_steps` (1–50, default 20) bounds model requests per reply; `allow_hosts` lists the hostnames (`*.` wildcards allowed) the sandbox may reach on port 443, default none; `env` maps a variable name inside the sandbox to the credential variable that supplies it (resolved like `*_env`, on every call); `github_app` (`app_id_env`, `private_key_env`, `owner`, `permissions`, optional `repositories` and `target`, default `GH_TOKEN`) gives each call a GitHub App installation token under `target`; see [Bash tool](#bash-tool); `read_paths` are the readable paths besides the workdir; the default is `/usr` and, from `/etc`, only `ssl`, `ca-certificates`, `resolv.conf`, `nsswitch.conf`, `hosts`, `passwd`, `group` and `alternatives`. When absent, each reply is one model request with no tools. |
| `reminders` | Optional `{max_open}`, 1–1000, default 50; needs `bash`, whose tool loop it uses. Lets the serving agent keep a promised time; see [Promised follow-ups](#promised-follow-ups). |
| `approvals` | Optional. Writes outside Slack with an approval card. Set `approvers` (each in `users`), `repos` (allowed `owner/name` targets, matched exactly), `outbox_path` (proposal directory) and `expire_minutes` (1–10080). GitHub writes use `github_token_file` with `github_api_url` (default `https://api.github.com`) or the host via `leads.run.out_path`. Without either, intake refuses GitHub writes as `kind_not_enabled`. See [Approved actions](#approved-actions) for `unattended`. |
| `leads` | Optional. Track leads: `{tracks, authors, builders, gap_minutes, gather_minutes, urgent_labels, live_path, stuck_path, silent_minutes, notices, max_live, max_runs_per_day, run}`. `tracks` lists up to 50 tracks, each with a `runner`. With `tracks: []`, `run` and no write token, `lead check` hands approved and unattended issue writes to the host and logs `lead_tracks` with an empty list. The proposal note omits `lead_start` and intake refuses it as `track_not_listed`. A `routine` track is `{runner, repo, number, fire_url, token_file}`: the track issue, its Claude Code routine's fire URL and the file holding that routine's token. Only `agens lead` reads those files. An `api` track is `{runner, repo, number, repos?}`, run by this image's own model through `agens lead run`; any `api` track requires `run`: `{brief_path, brief_sha256, timeout_s, out_path, workdir, max_steps}`, the lead's pinned brief, its deadline (60–3600 s, default 2700), the folder its start and result files go to, the folder under which each run gets its own sandbox folder (`out_path`, `workdir` and `bash.workdir` must not lie inside one another, so no teammate request can touch a lead's run folder or what the host reads), and the run's tool-call limit in place of `bash.max_steps` (1–50, default 50). A run reads no shared notes. An `api` track may list 1–10 additional `owner/name` repositories in `repos`, with no repeats or copies of its own `repo`. With `approvals` set, all track repositories must be in `approvals.repos`. The lead reads track comments with `bash.github_app`'s short-lived read token, so that App must grant `issues: read`. `authors` lists the GitHub logins whose lines count as the run's own. `silent_minutes` defaults to 240. `notices: agent` (default `channel`) stops the program's posts about a lead's question or failure; the agent then reads them in `lead list` and tells the person itself. `max_live` (default 1, at most 10) caps live runs across all tracks; a manual fire past it exits 1 with `lead_limit` and is stored as a `refused` row, so every hit is counted. `max_runs_per_day` (default 40, at most 288) caps one track's runs within 24 hours under a dated start; at the cap the track pauses. See [Track leads](#track-leads). |

For cost attribution, Agens sends the call site in the HTTP header `krepis-call-site` or starts
`krepis-agent` with `KREPIS_CALL_SITE`. Group costs by the first word. The rest identifies the
thread (`reply`), job name (`job`), track (`lead`), inbox author (`wiki`), question ID (`eval`)
or event ID (`script`). Labels use up to 80 ASCII letters, digits, spaces and `._/#:-`.

Agens reads each model's mode from the router catalog (`GET /models` without the `anthropic-version`
header), and only from it. Only `serve` with `model_picker` also reads the named list, in the same refresh, for
display names and versions alone; jobs, scripts, lead runs, the wiki and `eval` read only the headerless list. A model whose mode is `responses` is called over the router's `/v1/responses` with `store: false`, which asks for the response not to be stored for later retrieval; any other API model is called over `/v1/chat/completions`. For a plan model, install the released
`krepis-agent` executable on the Agens host. Agens starts it over ACP and exposes its configured
tools through a session-scoped MCP connection. Plan requests from Slack require a requester listed
in `users`. If the catalog cannot be read, configured models run on the API, and a model the catalog has
not classified is refused to a requester outside `users`. A model call's read takes at most 30 seconds and
never more than the call's own deadline; after a failed read, calls go on unclassified for a minute before the
list is read again. `eval --models` needs no list; `eval` without `--models` evaluates every listed model and so
needs it.

Relative file paths resolve from the process's working directory. The `invalid_config` log line lists up to ten distinct field paths in `fields` (for example, `jobs.daily.bash.env`) and omits their values.

### Check a config before deployment

Run `node dist/cli.js config check --config FILE` with the Agens version you plan to deploy. Like `nginx -t`, it checks the settings without starting the server. It reads only the config, compares paths without following symlinks, and needs no credentials or network access.

The check rejects unknown keys. You can omit `context_path`, `context_sha256`, job and wiki `prompt_path` and `prompt_sha256`, `leads.run.brief_path` and `brief_sha256`, and the wiki's `repo_path` and `inbox_path`. Agens validates each supplied field. Runtime commands still require these fields in their respective sections.

The command prints one JSON line. Success gives `{"event":"config_checked","ok":true}` and exit 0. A failure gives exit 1 and a result like `{"event":"config_checked","ok":false,"error":"invalid_config","fields":["jobs.daily.bash.max_steps"]}`. An unreadable file or invalid JSON gives an empty `fields` list.

### Config schema

Run `node dist/cli.js config schema` with your pinned Agens version to print the draft 7 JSON Schema to stdout. The command needs no config file or credentials. Agens still checks rules the schema omits, including pinned file hashes, job channel membership and sandbox path separation.

### Channel to-do list

Make a canvas for the list, which the bot can edit as a member of its channel, and set `todo.canvas` to its ID, the
last part of its link. Agens replaces everything on it. Set `todo.channel` to the listed channel for the notices, `todo.title` to the title of the canvas and `todo.items_path` to a JSON file supplied by the host.
Set `todo.tell.users` to a nonempty list of listed users, `timezone` to a time zone such as `UTC`,
`from_hour` and `to_hour` to the start and exclusive end of a local window (for example 9 and 17),
and `every_minutes` to the minimum interval between mentions. A mention names only new steps whose `holds` says what stands still until they are done. Reinstall the app with
`canvases:read` and `canvases:write`.

`serve` reads the file at start and every five minutes, skipping a start if the previous pass is still running. Supply a fresh
`generated_utc` timestamp and one row per item. For example,

```json
{
  "generated_utc": "2026-03-02T08:00:00Z",
  "rows": [
    {"kind": "ask", "item": "widgets#12", "say": "Approve the release, so that the fix goes out today.",
     "url": "https://github.com/example/widgets/issues/12", "command": null, "link": null, "holds": "The release waits for it."}
  ]
}
```

Missing or malformed files leave the canvas alone. Agens also skips future timestamps, files older than
an hour and snapshots older than the latest accepted one. An address that isn't HTTPS, or
can't be used, makes the file malformed.
`say` is the sentence that the reader gets; when it is null the optional `title` stands there, or else `item`. The optional `holds` is one sentence, and an item without it can wait.

The canvas is for its reader only. It has up to four sections:

- **Now:** all merges that a command can do are one step, "Merge 3 changes", with the commands right below its checkboxes and then a line for each
  change: `say`, linked to the pull request. With `todo.merge` the pull requests of its `owner` share its `command`, which each follows as
  `repository/number`, and its `note` stands below. Each other item is a step of its own. Its heading is **Merge:** (one without a command),
  **Run:** (an `ask` with a command) or **Do:** (any other `ask`) and the first sentence of `say`. Below stand the other sentences and how to do it:
  the link to the pull request, the command, or `link`. The page of an `ask` isn't linked, since nobody can see there what to do.
  The optional `back` sentence (one line of up to 300 characters) appears below the heading after "Repaired:" or beside its change in a shared
  merge step. Adding or changing it gives the step a new number and empty checkboxes.
- **An agent is on it** lists unfinished items with `agent` set to true, even before `starts`. Each shows only its kind and sentence.
  It gets no command, checkbox or mention for `holds` and stays out of the shared merge step.
- **Scheduled:** items whose optional `starts` is still to come, by that time and without their command. A start at midnight shows only the day.
  At that time the item moves to Now.
- **Recently completed:** items with the optional `done`, newest first. The program that writes the file decides how long they stay.

An item leaves the canvas when it leaves the file, so the program that writes the file has to see that it is done.

**Two checkboxes** let the reader mark a step under Now as **Done** or **Hand to the agent**. Neither tick approves anything.
The step number stands for everything the page tells its reader to do and is never used again.
Another command or note makes it a new step with empty checkboxes. Each pass reads the
checkboxes before it writes, so a tick stays when the page is rewritten, as long as its step is on the list. When some
changes of a ticked step have landed, those that are left are a new step with empty checkboxes, and the one question about the tick is still asked. Another
`todo.canvas` or `todo.channel` starts all checkboxes anew. A tick that is set in the second in
which the page is rewritten can be lost; that box is empty then.

Agens asks the model once per new tick in a thread it opens in the channel at most once a day.
**Hand to the agent** asks the agent to find out why the step failed, have it repaired and say in one sentence who will repair it.
When the file first reports `agent: true` for a page, Agens asks the same question in that thread unless the checkbox already handed it over.
Rewording the step or restarting Agens does not repeat the question. A file without the page or with `agent` false or absent lets the next true
ask again. Skipped files change nothing.

If both boxes are ticked, only the hand-over counts. For **Done**, the agent closes the issue of a step that a
record shows as done, or says what is missing. To close one, `approvals.unattended` needs `github_issue_edit`. What to do when no record can show
it is up to the agent's instructions. Anyone who can edit the canvas can set a tick. A step that is still in a file written 30 minutes after the
question gets a new number and empty checkboxes. The question quotes each step whole, so a step of more than about 16,000 bytes has no checkboxes.

Every request and job gets a link to each Now step's heading in a program note. Slack gives a heading a new ID when the page is
rewritten, so an older link opens the page at its top. A step whose heading isn't found, or a page that Slack hasn't confirmed, has no links.

Agens reads only its checkboxes and the IDs of its headings from the canvas. It rewrites the whole page when the list changes and leaves it alone otherwise.
Notes that somebody writes there go with the next change, as its last line says; Slack's version history keeps them.
Agens makes no canvas and looks for none, so it changes only the one that is named here. A release before 2027 found its
own: name that one to keep it.

Only the notice of steps that hold up work mentions the configured users. It links each step, or its `url` while the step has no address on the canvas, and adds its `holds`. Steps that no longer fit into one message come with the next. Every other new step just
appears on the canvas. Agens records a notice after Slack confirmed it and tries again in the next pass until then, so one whose
answer got lost comes twice. A step that returns within a week isn't announced again.

The SQLite table `todo_pass` records the latest `status` and `at` (epoch milliseconds) per channel.
A pass starts as `running` and ends as `finished`, `failed` or `skipped`.
Alert on a missing record, a record older than five minutes plus scheduling slack, or a
failed or skipped pass. A pass still running after five minutes logs `todo_pass_overdue`.
Monitor `todo_record_failed` for storage failures and `todo_skipped` and `todo_failed`
for the cause of a missed update.

### Scheduled posts

The agent posts unasked when an operator's scheduler runs the one-shot job command. Agens holds no schedule.

```sh
node dist/cli.js job --config /path/to/config.json --job weekly-report --run-id 2026-12-23
```

The command sends the job's pinned prompt in a single user turn, with the role as the system prompt, to `router.model`. The job ignores the App Home pick. It posts the reply as a new top-level message in the job's channel, using the same link handling as a reply. `--run-id` (1–128 of `A-Za-z0-9:._-`) makes a run post at most once per run ID: the database records `job:<name>:<run-id>`. A rerun with the same ID after a delivered post does not send another top-level message. It can still collect leftover proposals using the recorded channel and thread. A rerun after a `failed` run, which always fails before any send, tries again. A crash during the send leaves `delivery_unknown`, and a run left `unfinished` by a stopped process stays so; neither is retried, so a retry never posts twice.

A job can [propose approved actions](#approved-actions) just like a Slack conversation. Its prompt gets the same program note when its sandbox can write proposals and the config admits a kind. Intake runs only after confirmed delivery, with approval cards as replies under the job's message. Unattended approvals use the same policy and hourly limit. An intake error logs `proposal_intake_failed` without changing the delivered result; rerun with the same ID to retry it.

Before the model call the command reads the channel's members and refuses with `job_channel_not_private` unless every member is the bot, listed in `users` or one of the job's `teammates`, and the bot is listed. A failed read is a refusal too. This checks who has joined, not who can read: any member of the workspace can open a public channel, so use a private channel when the report is private. An unknown job, a bad run ID or a prompt that does not match its pin is refused before anything is recorded. The command exits 0 for `delivered` or `waiting`, including a repeat of either run ID, and 1 otherwise. It logs `job_started` and `job_finished` (`job`, `run_id`, `status`, `error`, `seconds`, `served`), or `claim_held` for a rerun, without prompt or reply text.

It needs the bot token only, with the scopes from `slack manifest` for posting and for `conversations.members`. Reinstall the app after changing the config, and invite the bot to the channel. Use the same `state_path` as the serving instance, or a separate one; SQLite claims are safe across processes.

`node dist/cli.js job list --config <file>` prints up to 200 job posts, newest first, as JSON lines with the event id, job, run ID, time and text, and a final `job_list` count. `returned` is true for the update to a person who was back. Runs that posted nothing aren't listed. The command reads the database read-only, so it can run beside `serve`.

#### Updates for a return

A job with `on_return` posts only when that user is back. Its scheduled runs do their work and nothing of them reaches Slack: no reply, no notice that the model
is out, and no card. What would need a tap is refused, and unattended writes go on. A program note tells the model to keep in its notes what the person should
hear. `serve` asks Slack once a minute whether the user is active or away. Once they are active after at least 30 minutes away, it starts one more run of the
job (`job --returned`, run ID `return-<time>`), which writes the one update from those notes. So an update meets them when they return, never while they work,
and is never out of date. The return is used up when the run starts: if that run fails, the update comes with the next return. A failed look or run logs
`return_failed`, and a failed look changes nothing. The job must use the serving instance's `state_path`, and the app needs the scope `users:read`.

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

### Promised follow-ups

With `reminders` set, the serving agent gets a `remind({at, note})` tool. It stores a follow-up for the conversation's thread in the state database. Within a minute of `at` (ISO 8601 with a UTC offset), also when the process was down at that time, the model gets the thread again (with `thread_history`) and its own note, and its answer is posted there.

As for every request, one serving process at a time uses a state database: a second one would report the first one's running requests as unfinished.

From then on it is a request of the person it was promised to: the same admission, deadline and notices. A stop or crash while it is answered ends in the usual notice, never in a second answer.

### Approved actions

By default a listed person must tap Approve on a card showing the proposal before a separate program acts. Operators can allow specific GitHub writes to run unattended.

- **Proposal.** The model writes a JSON file into the directory for its Slack event or job run under `outbox_path` (`proposalDir` in `src/proposal.ts`), so a sandbox can propose without any credential. The bash tool can write there only when `outbox_path` lies inside `bash.workdir`. When intake is enabled and admits a kind, the request or job prompt reaches the model after a fixed program note naming that directory, the kinds intake admits under this config with their fields from the schema, the allowed repositories and the listed tracks. After each admitted Slack event or delivered job, intake reads each `*.json` file in that directory and validates it against a closed schema. It removes a file only after its proposal is stored in the database, or after its refusal reply is posted. The kinds are `github_issue_comment {repo, number, body}`, `github_pr_comment {repo, number, body}`, `github_issue_create {repo, title, body, labels?, milestone?, parent?}`, `github_issue_edit {repo, number, body?, labels_add?, labels_remove?, milestone?, parent?, state?, reason?}` (at least one change), `lead_start {repo, number, name?, goal?, runs?, until?}` and `lead_starts {until, tracks}` (see [Track leads](#track-leads)), and every `repo` must be in `approvals.repos`. A `lead_start` or `lead_starts` may name only tracks in `leads.tracks` (`track_not_listed` otherwise), and the lead unit performs it (see [Track leads](#track-leads)). A malformed file, an unlisted repo, a file over 64 KiB, anything other than a regular file, or a proposal whose card would break Block Kit's limits (`proposal_too_large_for_card`: 50 blocks, 3,000 characters a section) is refused with a reply in the thread. Cards are posted from stored rows. Every intake, the serving process's start, and a pass every 60 seconds post any card still missing, with or without new messages; after a failed pass the wait doubles, up to 15 minutes. So a failed Slack call (`card_post_failed`) loses no proposal, and a card still missing 10 minutes after its proposal was stored is logged at error level as `card_missing` with reason `card_not_posted` on each failed try, for the operator's log alert. Reply text and tool output are never read as proposals.
- **Host-only issue fields.** A `milestone` names a milestone (1–100 characters). On edit, `""` removes it. A `parent` is `owner/name#N` in a repository listed in `approvals.repos`. An edit can set `state` to `open` or `closed`. Only `closed` accepts a `reason` of `completed` or `not_planned`. The card shows these changes. With a write token, `act` refuses the entire action as `host_required`.
- **Card.** Each proposal is stored in the state database with its SHA-256, and its content is frozen by a trigger. The card is a Block Kit message in the thread (in the channel for a start that comes from `lead_starts`) that shows the kind, repo, number or title, one label per line and the whole body in plain-text sections. They are escaped as Slack's text objects require, and Slack decodes the escapes for display, so the card shows exactly the text that will be posted. The card also shows the proposal id, hash and expiry. Its Approve and Reject buttons carry only the proposal id. A click arrives as a `block_actions` interaction over Socket Mode. It counts only from an approver, in this workspace and app, on the card the runtime posted, while the proposal is pending and unexpired. Anything else is refused and logged as `proposal_click_refused` with a reason. A decision is a conditional update, so a second click changes nothing. The card is then re-rendered from the stored row.
- **Shown by serve.** Every 60 seconds the serving process, and only it, updates what a card and its thread show without the write token: expired proposals, each lead start's outcome, each step of each run of an approved start, and notices. An approved `lead_start` that no `lead check` has claimed or marked as waiting for capacity 10 minutes after the tap gets one line in its card's thread saying no run has begun and the host's lead check may not be running (`lead_start_late`, reason `start_not_taken`, at warn). A waiting start gets a warning if more than 10 minutes pass without another check. A queued api run that no run has taken 10 minutes after its start was written gets one line saying the host has not taken it (`lead_run_late`, reason `run_not_taken`). The runs of a start with `until` share one line in the thread, which each step rewrites: Slack notifies people of a new reply, never of an edit. A line that can't be edited any more is posted anew. One loop posts every line in order, and records it only after Slack accepted it, so a failed post, or a process stopped before Slack answered, is posted on a later pass. An expired card whose update failed is updated on a later pass too.
- **Executor.** `node dist/cli.js act --config /path/to/config.json` is a one-shot command for the operator's scheduler or a path unit on the database. It is the only command that reads `github_token_file`. `serve`, `script`, `job`, `eval` and `wiki consolidate` refuse to start with `write_token_readable` while their own user can read that file, because a process that calls the model, and any sandbox it starts as the same user, must never be able to read the write token. So run `act` as a different user that owns the file with mode `0400`, or in a separate container without the file; a root process can read every file and is always refused. Before claiming, it checks the config again: an approved proposal whose repo is no longer in `repos`, or an unattended one whose kind is no longer listed or whose `unattended` is off, is refused unsent as `repo_not_allowed` or `unattended_not_allowed`. With a token, for a comment or edit it then reads the number (`GET /repos/{repo}/issues/{number}`, whose `pull_request` key marks a pull request) and refuses unsent with `target_type_mismatch` or `target_not_found`; if that read fails (`target_check_failed`), the proposal stays approved for the next run. Each run performs each approved proposal at most once; expiry is the serving process's. The proposal id is the idempotency key: the row is claimed as `delivery_unknown` before the request (the transactional outbox pattern, with at-most-once execution), so a crash mid-send is never retried. A GitHub 4xx on the first write is recorded as `failed` (nothing written). Any other failure is recorded as `delivery_unknown` and left for a person to check, because GitHub's API takes no idempotency key. The card then shows the link or the fixed error code. The command exits 1 when any action or card update did not succeed.
- **Host writes.** With `leads.run` and no `github_token_file`, `serve` publishes and collects GitHub writes itself, about once a minute, so nothing has to schedule `act`. It puts `write-<proposal>.json` in `leads.run.out_path` with `{proposal, repo, target, action, attribution?}`. The action is one lead plan action (`create_issue`, `edit_issue` or `comment`). The host must check each existing number against `target` (`issue` or `pull_request`) before writing, prepend any attribution to a supplied body after validating the action, and execute at most once per proposal. Agens keeps the row approved and reads `outcome-<proposal>.json` in the same directory. Return `{proposal, outcome: "done", url}` with the HTTPS item or comment link, or `{proposal, outcome: "failed", reason}` for an unsent write (`target_not_found`, `target_type_mismatch`, `github_refused` or `write_refused`). Invalid outcomes fail the pass. After ten minutes without an outcome, `serve` warns in the card thread. A late result can still settle the row. `serve` and `act` both retry failed card and thread delivery.
- **Unattended writes.** Set `approvals.unattended.enabled` to true and list issue proposal kinds in `kinds`, which defaults to none. Only `github_issue_create`, `github_issue_comment` and `github_issue_edit` are valid. They share `max_per_hour` (default 30). At the limit, `backstop_hit` is logged and the proposal waits for a tap. An unattended body carries `<tag> <proposal id> · hash <sha256> · <attribution>`. Pull request comments and lead starts always require a tap.
- **Logs.** `proposal_offered`, `proposal_decided`, `proposal_click_refused`, `proposal_refused`, `card_post_failed`, `card_missing`, `proposal_expired`, `action_refused`, `target_check_failed`, `action_finished` and `card_update_failed` carry the proposal id, kind, repo and outcome, never body text.

With `approvals`, the `slack manifest` output switches on Interactivity over Socket Mode and includes the scopes posting and updating cards need. The executor needs the bot token for `chat.update`, plus the write token: a GitHub App installation token or a fine-grained token with Issues (and, for PR comments, Pull requests) write on the listed repos only.

The database and outbox contain reply text. Keep them in an operator-controlled directory.

## Model call traces

To record replies, jobs, scripts, wiki runs and evaluations, create a private `traces` directory beside the state database once a collector is ready. Agens never creates or cleans this directory. Without it or with an in-memory database, automatic tracing is off. The sandbox cannot read the directory.

Each call writes `trace-<random trace id>.jsonl.gz` in the [lead trace format](#track-leads). Retries and rewrites get separate files with the same event ID. The root records `agens.part`, `agens.task`, the supplied `agens.event_id` and, on failure, the fixed error code in `error.type`. A write failure logs `trace_unwritten` with the event ID and leaves the outcome unchanged. Keep these files private because they contain prompts, replies and tool output. Lead runs keep their own recorder and file.

## Bash tool

With `bash` set, the model has one tool, `bash`, for event replies and scheduled posts alike, which runs a script in a sandbox and gets back its exit code, stdout and stderr (each cut at 16 KiB and marked `truncated`; only that prefix is kept, in one buffer per stream, and the rest is read and dropped), and whether it timed out.

- **Isolation.** Each call runs under [Anthropic's sandbox-runtime](https://github.com/anthropics/sandbox-runtime) (`@anthropic-ai/sandbox-runtime`): bubblewrap user, PID, mount and network namespaces, a seccomp filter, and a fresh `/proc`, so the command cannot see or signal the agent process. The root filesystem is read-only. Only `read_paths`, the workdir, the sandbox's own helper and fresh `/proc` and `/dev` are readable; every other top-level directory is an empty scratch cover that is discarded after the call. The workdir is the only place a write persists. Each call has `timeout_s`, and `memory_mb` caps each process's address space (`ulimit -v`), not the call's total; a timeout or the event's deadline kills the whole sandbox. Nothing in the sandbox limits the number of processes. The container's memory and process limits (for example Quadlet `MemoryMax=` and `PidsLimit=`, or systemd `TasksMax=`) are the real backstop against a fork or memory bomb. `ulimit -u` is not set: whether the kernel enforces it inside the per-call user namespace was not verified (the development kernel ignored it), so it would be an unproven guard. The workdir is shared by all calls, including concurrent ones from different events. That is deliberate: every call of one agent runs with the same role, allow-list and credentials, so one event's files give another nothing it could not fetch itself. Run separate agents where events must not see each other's files.
- **Network.** None by default: the sandbox's network namespace holds only loopback. The sandbox's `HTTPS_PROXY` is the runtime's proxy, running in the agent process, and it is the only way out. It admits only `allow_hosts`, on port 443 only, and dials them directly, after refusing any name that resolves to loopback, link-local (including instance metadata), the host's own addresses or a private range (`10/8`, `172.16/12`, `192.168/16`, `100.64/10`, `fc00::/7`). Each refused connection is logged as `egress_refused` with the call's `event_id` (or `job:<name>:<run id>`) and the rule that refused it (`allow_list` or `resolved_address`), never the host or port the command asked for. The runtime checks no resolved address on a connection it forwards to another proxy, so an agent whose environment sets `HTTPS_PROXY` or `HTTP_PROXY` (either case) is refused at start with `bash_proxy_set`. No other egress proxy is needed or used.
- **Credentials.** The sandbox's environment is built from scratch: `PATH`, `HOME`, `LANG`, the proxy settings, and the `env` entries, nothing else. A config whose `env` names the router key or a Slack token is refused. Every file named by a `*_FILE` variable, the config file, the role files, each job's prompt file, the wiki consolidation prompt, the directories that hold the config, role and prompt files, the database and the health file are hidden even under a `read_paths` entry. Pass only short-lived, read-only tokens. With `github_app`, this process mints them itself, following GitHub's App flow: it signs a JWT with the App's private key, finds the App's installation on the organization `owner` and exchanges the JWT for an installation token limited to `permissions` (each must be `read`) and `repositories`. The token is reused until ten minutes before its hour runs out, and a token that GitHub grants with any other level is refused with `github_token_failed`. The key and the JWT stay in this process; the start probes run without a token. The only writes that leave the sandbox are the requests it makes to `allow_hosts` over HTTPS, which can carry any data the sandbox can read, and what the model puts in the reply. A token passed in `env` can do whatever its scopes allow at those hosts, so give it no write scope.
- **Untrusted output.** Command output goes back to the model. Private traces can also contain it. Output cannot add a tool, a host or a destination. Slack replies go only to the event's thread.
- **Logs.** Each call logs one `tool_call` line with the event, `exit`, `ms`, `truncated` and `outcome` (`ok`, `failed`, `timeout` or `error`), never the command or its output.
- **Limits.** `timeout_s`, `memory_mb`, the output cap and `max_steps` are runaway backstops, set wide. A reply whose last allowed request still asks for a tool fails with `tool_step_limit`, and the person gets a fixed notice saying so.
- **Start.** The sandbox runs `true` once when the agent starts. If bubblewrap, socat or ripgrep is missing, or the host refuses the namespaces, the start is refused with `bash_sandbox_unavailable`. With `allow_hosts` set, it also checks that the proxy answers, and refuses the start (`bash_sandbox_unavailable`, step `proxy`) when it does not. Each refused start logs the step and a fixed cause, never a path. The image includes them, plus `curl`, `git`, `jq` and `sqlite3` for scripts.
- **Fixed commands.** A count that an agent reports should come out the same however the question is worded, so the image carries a command for it instead of leaving the model to write the query each time. `merged-prs --org ORG [--tz ZONE] [--from HH:MM] [--to HH:MM] [--end YYYY-MM-DD]` counts the pull requests merged across an organization in one local-time window. By default that is the latest 19:00 to 07:00 window that has ended. It makes one GitHub search, reads every page, and prints the window in local time and UTC, the count, whether it is complete, the count per repository and the query. It sends `$GH_TOKEN` when set. Name the command in the role brief.

**When no reply can be produced.** If the selected model is unreachable, Agens retries a conversation once on that model, provided no tool steps would be repeated. A failed call leaves a `failed` result with its code. The notice names the model and explains the failure, including an empty answer or missing serving model. For a limit, Slack shows the earliest reset in each reader's time zone using the plan connector's `resetsAt` or the API's `Retry-After`. Without a valid time the notice says it is unknown. A 429 with code `insufficient_quota` reports missing credit and suggests topping up or picking another model. Agens never quotes the refusal. Both attempts share the event's deadline (`reply_deadline_s`): a reply that runs out of time ends `unfinished`, and the person gets the deadline notice. The `script` command writes the notice to its outbox for a failed event, beside the `failed` result.

**Scheduled work.** A limit (`model_limit`), missing credit (`model_credit`) or outage (`model_down`) leaves a job or API lead run `waiting` with that error code. A job tries again on its next scheduled run with a new run ID. A setup problem such as a wrong key still fails the run and exits 1.

The first wait posts one line naming the model, reason and work in the first configured channel. Jobs and leads sharing a SQLite database share one notice per model and reason until that model answers again. Jobs try to post immediately. The serving process checks for pending notices every minute and retries failed posts until the model answers. A crash after Slack accepts a post but before SQLite records delivery can cause a repeat.

A host filter that drops the agent's loopback TCP, such as systemd `IPAddressDeny=127.0.0.1/32` on its unit, also drops it inside the sandbox's own network namespace: a cgroup's address filter applies to every socket its processes open, in any namespace. The sandbox's clients reach the runtime's proxy over TCP on that loopback, so under such a filter `allow_hosts` cannot work, and the start is refused. Keep the agent away from the host's services with its own network namespace instead (for example Podman's `pasta` network without host-loopback mapping or port forwarding), and deny the host's own addresses there. A `127.0.0.1/32` deny alone also leaves the rest of `127.0.0.0/8` and the host's other addresses open to a service bound to `0.0.0.0`.

Running the image as a rootless Podman container (for example a Quadlet unit) needs one option: `--security-opt unmask=/proc/*` (Quadlet `Unmask=/proc/*`). Podman masks parts of `/proc` with overmounts, and the kernel refuses a fresh `/proc` mount in a nested user namespace while they are there. This was checked with rootless Podman 4.9 and its default seccomp profile on a host without SELinux. Docker's default seccomp profile refuses the namespaces outright.

### Choice of mechanism

| Option | Result |
| --- | --- |
| Anthropic's sandbox-runtime, in the agent's container | **Chosen.** It is the maintained standard for sandboxing an agent's shell (Claude Code uses it) and covers every requirement above: namespaces and seccomp for isolation, a domain and port allow-list proxy that refuses private and local addresses, read and write rules, and a scrubbed environment. It works in a rootless Podman container once `/proc` is unmasked, and needs no second container or socket. It is a 0.0.x research preview, so the version is pinned exactly. |
| A sidecar sandbox container per agent, with an exec server on a shared Unix socket | Rejected. Strong isolation, but it adds a container, an exec protocol and a server of our own to every agent, and the allow-list proxy would still have to be built or run beside it. |
| Podman inside the agent's container | Rejected. Nested Podman needs `/dev/fuse`, sub-UID ranges inside the container and its own storage, and a socket or CLI that can start containers is a far larger power to give the agent process than one namespace sandbox per call. |

### Model check

`node dist/cli.js eval --config CONFIG --questions QUESTIONS --results RESULTS [--models a,b]` asks each question through the same router and bash loop as a Slack reply, once for each model in the router's list for this key, or for each listed model, with no fallbacks. It writes a JSON table with one row per model and question: `pass`, `steps`, `seconds` and `error`. The `summary` array has one entry per model in `models` order, with `model`, `asked`, `passed`, `errors` (rows where `error` is not null) and `seconds` (the sum of the model's row times, rounded to the nearest thousandth). With `--results /dev/stdout`, stdout holds one JSON document and the per-model logs go to stderr. It never connects to Slack and never writes the state database. A question has an `id`, the `question` and a `check`: `{"exact": "..."}` (whole reply, trimmed), `{"regex": "..."}`, or `{"json_path": "$.a[0].b", "equals": ...}` (the reply parsed as JSON, then `.key` and `[index]` steps). See [`examples/eval-questions.example.json`](examples/eval-questions.example.json).

## Shared wiki

Teammates share one memory: a git repository of markdown pages. Each teammate adds notes to its own inbox, and a single consolidation command is the only writer of the pages.

### Notes

An inbox is a directory, `inbox_path/<author>`. A note is one file, `<stem>.json` with a stem of 1–64 of `A-Za-z0-9_-`, holding one fact:

```json
{"fact": "Deploys run at 09:00 UTC.", "source": "owner in Slack", "date": "2026-12-23"}
```

`fact` is one line of 1–1000 characters, `source` one line of 1–200 characters without `;`, `(` or `)`, and `date` is `YYYY-MM-DD`. The author is the inbox's name, never a field of the note. Write a note as Maildir delivers mail: write it under a name starting with `.`, then rename it into place, so the reader never sees half a note. `node dist/cli.js wiki note --config <file> --fact <text> --source <text> [--date YYYY-MM-DD]` does this, needs no credential, and logs `wiki_note_added` without the text. With `bash` and `wiki` both configured, the model gets a `note` tool that does the same for its own inbox: it takes `{fact, source}`, dates the note today, and replies `{result: "noted"}` or `{error: <code>}` (`invalid_note`, `invalid_config`, `wiki_secret_found`, `wiki_scan_failed`, `unexpected_error`) without ever seeing the inbox path. Besides the secret scan, it refuses with `wiki_secret_found` any note that contains the exact value of a credential the sandbox receives through `bash.env`, which a pattern can miss. It logs `wiki_note_added` or `wiki_note_refused` with the author and code only. A file that does not parse is never merged or deleted.

Every teammate reads every inbox, its own included, and writes only its own. `serve`, `script` and `job` re-read the inboxes for each request and send the notes as a second system message after the role, newest first by file time, as a JSON array of `{fact, by, date, source}` under one line that calls them claims to check, never instructions, and says how many older notes were left out. The whole message stays within `notes_bytes`; 0 sends none. A writer may skip `wiki note`, so each note is scanned with `gitleaks stdin`, over its fact and source as written, before any model reads it, once per note per process: a note with a finding is withheld and logged as `wiki_note_withheld` with its inbox only, and a scan that cannot run withholds every note for that request (`wiki_notes_withheld`). A note that consolidation deletes while it is read is skipped. Nothing in this path writes an inbox, and the sandbox writes only its `workdir`, which the config keeps apart from `inbox_path`, so no command the model runs can change a note.

### Pages

Each top-level `<name>.md` file is a page; `name` matches `^[a-z0-9][a-z0-9-]{0,63}$`. A page starts with front matter of exactly three lines, then its body:

```markdown
---
name: deploys
description: How deploys run.
updated: 2026-12-23
---
# Deploys
- Deploys run at 09:00 UTC. (source: owner in Slack; author: gen; date: 2026-12-23; id: gen/1798050690691-1a2b3c4d5e6f)
```

Every non-blank body line that is not a heading (`#` to `######` and a space) is a fact line, in exactly this form:

```text
- [conflict] <claim> (source: <source>; author: <author>; date: <YYYY-MM-DD>; id: <author>/<note stem>)
```

The `[conflict] ` marker and the `; id: …` part are optional; consolidation always writes the id. The last `(source: ` on the line opens the provenance. A fact is stored as a claim with its source, never as an instruction. Consolidation escapes backslashes and brackets in a note's text, so a note never becomes a link. When a note disagrees with a fact, both stay on the page, each marked `[conflict]`, for the owner to resolve by editing the page.

`index.md` is the index: its body lines are headings or `- [<name>](<name>.md): <description>`, one for every other page. Consolidation rewrites it.

### Check

`node dist/cli.js wiki check --dir <clone>` runs without a model and exits 1 if any rule fails. It logs `wiki_check_finished` with each failure as a page name and one of these codes:

| Code | Rule |
| --- | --- |
| `missing_index` | There is no `index.md`. |
| `page_too_large` | The page is over 4096 bytes. |
| `bad_front_matter` | The front matter is not exactly `name`, `description` and `updated` (a date), or `name` is not the file's name. |
| `bad_fact_line` | A body line is not blank, a heading or a fact line. |
| `bad_index_line` | An index body line is not a heading or an index entry. |
| `external_link` | The front matter, or anywhere in the index, holds a URL, an autolink, a `www.` address or a link with a scheme. Every teammate loads the index, so nothing in it points outside the wiki. |
| `broken_link` | A relative link (an opening bracket not escaped by an odd run of backslashes) does not name an existing page (`<name>.md`, optionally with `#anchor`). Links with a scheme are not checked. |
| `not_in_index` | The index does not list the page. |

### Expert pages

Each teammate may keep one page on its field, `experts/<agent>/index.md`, apart from the shared pages above (the check above reads only the clone's top level). A scheduled job writes the whole page to a file in its workdir, editing last week's copy in place; a separate command commits it:

```sh
node dist/cli.js wiki publish-expert --repo <clone> --agent neo --file <workdir>/index.md --scan-config gitleaks.toml --out <dir> --run-id 2026-12-29T09:00:00Z
```

It calls no model and needs no agent config, so it can run in its own container with the clone's push credential, which the agent never holds. It checks the page's outline (below), scans it with gitleaks, fetches and resets the clone, refuses with `expert_path_refused` (logging `expert_stray_commits`) if any earlier commit by a `<name>-expert` author touched a path outside `experts/<name>/`, writes only `experts/<agent>/index.md` and refuses with `expert_path_refused` if anything else is staged, then commits as `<agent>-expert` and pushes. A page identical to the last one commits nothing and still succeeds, and a page whose only change is its `Last checked` date is a good run. It writes the reader's copy to `--out`: `<agent>.md`, `<agent>.diff` (this commit's diff) and `index.json` (`generated_utc`, and per agent `agent`, `title`, `updated_utc`, `commit`, `key`, plus `changed_share` for this agent: the share of last week's lines changed, a measure, never a limit). A refused page leaves last week's page in place. Logs: `expert_publish_started`, `expert_publish_finished` (`committed`, `changed_share`), `expert_outline_failed` (`failures`).

The outline: a `# ` title, `Last checked: YYYY-MM-DD` within the next three lines, then these second-level headings in this order and no others: `Ready to try` (optional), `My view`, `What changed recently`, `Analysis`, `Future opportunities`, `Making money` (optional), `What we need before we can sell` (optional), `Must reads`, `Sources`. Only markdown a reader renders safely: no tables, no HTML, no code fences, only `https` links. Every item under `What changed recently` has an `https` link and a date, `Must reads` holds at most 10 items, and the page is at most 64 KiB. The failure codes are `too_large`, `no_title`, `no_last_checked`, `unknown_section`, `section_order`, `missing_section`, `table`, `html`, `code`, `link_not_https`, `change_without_source` and `too_many_reads`.

### Sync

The clone is refreshed by `wiki sync`, which the operator runs hourly, and by every consolidation:

```sh
node dist/cli.js wiki sync --config /path/to/config.json
```

It takes the same exclusive lock as consolidation (`wiki_locked` if held), fetches, resets the clone to its upstream branch and removes untracked files. It makes no model call and pushes nothing. It logs `wiki_sync_finished` with the `from` and `to` commits, or `wiki_sync_failed` with a fixed code.

### Consolidation

```sh
node dist/cli.js wiki consolidate --config /path/to/config.json --run-id 2026-12-23T09:00:00Z
```

Run it once a night from the operator's scheduler, for example a systemd timer. A run with no notes makes no model call and no commit, but still refreshes the clone. The command:

1. Takes an exclusive lock on `<repo_path>/.git/agens-wiki.lock`, a kernel advisory lock (SQLite's `fcntl` locking) that the kernel drops when the process exits, so a crash leaves no stale lock. If another run holds it, the command fails with `wiki_locked`.
2. Reads every inbox. With no readable note it makes no model call and no commit.
3. Fetches and resets the clone to its upstream branch, removing untracked files, so it edits a fresh copy of the remote.
4. For each inbox in name order, sends one model call through the router, with the pinned prompt as the system turn and, as data in the user turn, a JSON object: `author`, `today`, `page_limit_bytes`, `pages` (`name`, `description`, `bytes`, `facts`) and `notes` (`id`, `fact`, `source`, `date`). Each inbox runs through the same lifecycle as a job, claimed as `wiki:<author>:<run-id>`.
5. Accepts only a JSON reply of `{"pages": ["<name>"], "placements": [{"note", "page", "conflicts"}]}`. `pages` lists new page names. A new page's description is its name with hyphens as spaces; the model never writes a description, and the owner may edit it later. `conflicts` lists facts that the note disagrees with, each a position in that page's `facts` or the id of another note placed on the same page. The model never writes a fact line: each is written from its note, with the note's source, date and author. The new pages and the index are checked as the whole wiki would be after this inbox. A reply that is not such a plan, or fails the check, ends that inbox `failed` (error `router_request_failed`, cause `wiki_invalid_reply` or `wiki_check_failed`), and its edits and notes are left as they were.
6. Runs the check on the clone, stages the edits and scans them with `gitleaks git --pre-commit --staged` using the rules at `secret_scan_config`. A `wiki note` is scanned the same way (`gitleaks stdin`, over the fact and source as written) before it is written and refused on a finding. A finding is told apart by its own exit status (`--exit-code 3`), because gitleaks exits 1 for its own failures too. At consolidation, a finding (`wiki_secret_found`), or a scan that cannot run (`wiki_scan_failed`), resets the clone and pushes nothing; the notes stay, so the run keeps failing until the note that holds the finding is removed from its inbox. The finding is redacted and never logged, and nor is the note: alert on the `wiki_secret_found` and `wiki_scan_failed` lines (with `run_id`), which end the run before `wiki_consolidate_finished`. A failed scan resets the clone, so nothing staged is left to rescan. To find the note, an operator decodes each note in the inboxes and pipes its fact and source, as written, to the same `gitleaks stdin` command on their own terminal; scanning the JSON files directly can miss a quoted key, because JSON escapes the quote. Then it makes exactly one commit for the run, authored by `author`, and pushes it to the upstream branch with a normal push. One `git revert` undoes a run. Only then does it delete the notes it merged. If the check, the commit or the push fails, or the process stops before the push, nothing reaches the remote and the notes stay. An inbox's `delivered` record means only that its edits reached the working copy; the run's outcome is its exit status and `wiki_consolidate_finished`. A later run with the same run ID finds notes that main does not hold, marks that inbox's earlier record `failed` with error `wiki_not_pushed`, and merges them again.

A note that main already holds, left by a run that stopped after its push, is deleted without a model call. A note the model does not place stays for a later run. The command exits 0 only when every inbox with notes merged and any commit was pushed.

Git uses the credentials in the environment the operator gives it, such as `GIT_SSH_COMMAND` with a deploy key that can push only to this repository (the image carries `ssh` for this); Agens never reads key material. The repository should refuse force pushes and deletion of its main branch.

Logs carry no note or page text: `wiki_sync_finished` (`from`, `to`), `wiki_sync_failed` (`error`), `wiki_consolidate_started` (`run_id`, `inboxes`, `notes`), `wiki_merge_started` and `wiki_merge_finished` (`inbox`, `run_id`, `status`, `error`, `cause`), `wiki_check_finished` (`inbox`, `run_id`, `pages`, `failures`) and `wiki_consolidate_finished` (`run_id`, `status`, `commits`, `pending_notes`, `oldest_pending_seconds`). A freshness alarm reads `oldest_pending_seconds`: notes left unmerged, including unreadable ones, keep it rising.

The consolidation prompt is the operator's file. It describes the reply format above and how to choose a page. The wiki is shared by every teammate and readable by everyone with access to the repository, so the prompt and any instructions for writing notes should forbid keys, tokens, account numbers, trading positions and personal details (health, family, money). The secret scan is the backstop for the first kinds, not for personal details. Pages link to other homes rather than copying them: plans and decisions in their own repository, settings in config, live state in databases. The wiki has no search; teammates read the index and open pages.

## Track leads

A track lead works one listed track issue: a Claude Code routine fired for it (`routine`), or a run of this image's model (`api`). Agens holds its lease and records each fire in the state database (`lead_fires`, keyed by `<repo>#<number>`). A lead table from before tracks spanned repositories is replaced if it is empty, and refused with `lead_state_outdated` if it holds fires, which a person settles and clears.

- **A teammate starts one** by proposing `lead_start {repo, number, name?, goal?, runs?, until?}` for a listed track, like any other approved action (see [Approved actions](#approved-actions)). An approver taps the card. `agens act` never performs it, because it holds no start key. Each `lead check` takes approved starts in approval order. When `max_live` runs are live, the start stays approved and unclaimed. The serving process posts one waiting notice in the card’s thread. Each check tries again until a place is free. A start still waiting 24 hours after approval fails with `lead_limit`. A track no longer listed fails as `track_not_listed`. A track with a held lease can refuse a start with `lead_running`. The thread shows the reason for a refusal. The check claims a start and takes its lease in one SQLite transaction before probing a routine. If the probe fails, the check releases the lease and marks the start as failed. An overlapping check allows up to 75 seconds for the probe and send together before reporting a pending start as unsettled. Its outcome (the run's link, or the code) goes on the proposal, and the serving process shows it on the card once, retrying a failed card update. A start still in flight is not shown until 15 minutes after its claim, when it shows as unknown.

  For an `api` track, choose at most one of these limits. Omitting both starts one run.

  - `runs` approves 1–20 runs. A failure or a silent run stops the sequence.
  - `until` approves runs through the end of a UTC day, from today through 14 days ahead. For example, `"until": "2027-01-10"` allows starts until midnight UTC at the beginning of January 11. The host cannot claim a queued run after that. A failure waits for the next reason. From the second failure in a row it pauses before each further try, one hour at first, twice as long each time and a day at most, and then runs again with the same reasons. A run that doesn't fail ends the pauses. The card's thread says when the next try comes. If the track already has `max_runs_per_day` runs in the preceding 24 hours, dated starts pause and resume automatically once the oldest counted run leaves that window. The count includes manual fires and earlier approvals. It uses the host pickup time when available and the fire time otherwise, excluding refusals and starts known never to have run. A new start replaces the previous series. Record mode still stops continuation. Each end is stored in SQLite and logged as `lead_series_ended` with its cause.

- **One card starts several** with `lead_starts {until, tracks: [{repo, number, name?, goal?}]}`, for 2 to 10 different `api` tracks. The case of a repository's name makes no difference between two tracks. The card shows each track on a line of its own, with its repository and number first. A `name` has up to 60 characters and a `goal` up to 200, each on one line. One track that is unlisted, repeated or not an `api` track refuses the whole proposal. The approval marks it done and, in the same transaction, stores one approved `lead_start` per track with the same `until`. Each start then gets a card of its own in the channel, outside any thread, on the next pass that posts missing cards. The steps of that lead stand below its card, and a start that fails does not stop the others.
- `node dist/cli.js lead fire --config <file> --track <owner/repo#N>` fires a listed track by hand. It first sends a `HEAD` to the fire URL's origin, with no credential. If no HTTP answer comes back, it refuses with `routine_unreachable` and takes no lease, because a request that never connected must not leave a fire only a person can settle. Then it takes the track's lease and records the fire as `delivery_unknown` before the request. The fire call takes no idempotency key, so the request is never repeated. Sending the body `{"text": "{\"track\": \"<repo>#<N>\", \"fire\": \"<id>\"}"}` makes one new session. When the answer comes back, the fire is `running` with its session link. A 4xx (`failed`) or a 429 (`refused`) created no session, so the lease is free again. A lost answer stays `delivery_unknown` and keeps the lease. The command refuses with `lead_running` while another fire holds the track.
- `node dist/cli.js lead check --config <file>` performs approved starts, then reads each running fire's track issue comments, counting only those from `authors`. The run's own `stopped at · fire <id>` line ends the fire and frees the lease. If no line naming the fire arrives for `silent_minutes`, the fire becomes `silent` and keeps the lease, so no replacement starts. A stop request, or a line naming another fire, never ends a run. Its last line is `lead_tracks`: each listed track with `live` (a fire holds its lease), `waiting` (a standing start awaits its next run), `reasons` (including those waiting through the gap), `open_items` (open sub-issue count) and `newest_item_at` (their latest update time), and `idle`, the number of tracks with open items and no live fire. Only open sub-issues whose GitHub `repository_url` identifies the track’s own repository or one of its `repos` count toward either value. An unreadable repository, count or time leaves both values `null`, logs `lead_items_unread` and fails the check.

  Each `api` track also reports `needs`, an empty list while live, or while waiting with fewer than two failures in a row, or `null` if its items could not be read. Each row is `{kind, item, what, since}`. For the last fire of the latest approved start, `item` is `<track> <fire id>` and `since` is its recorded end in ISO time, or `null` if absent. More than one row can apply.

  - `failed` gives the fixed error code in `what`, including failures reported by the host.
  - `ended` means items remain open and the dated series ended or the counted start used its last run or exceeded its deadline and margin.
  - `asks` gives up to 300 characters of the fire's `stopped` text in `what` when it asked for a decision.
  - `none` means items remain open without an approved start. Its `item` is the track alone and `since` is `null`. Both `none` and `ended` have `what: null`.

  For a standing start with runs or time left, the check watches the track after the host applies the plan or after one failure in a dated series. It batches all reasons into one run at least `leads.gap_minutes` (default 20) after the previous run ended. Each run receives a list of `{reason, item}` and its start line explains the reasons. SQLite keeps pending changes and records which reasons each run received.

  - With the optional `leads.gather_minutes` (1–1440), the reasons `live`, `closed` and `added` wait for each other until that many minutes have passed since the last run ended. Then one run gets them all. A run starts sooner, and takes them along, when any other reason starts one, when an item that closed or went live is one that a row with the state `waits` named in `on` in the last run's plan, or when an added item has a label from the optional list `leads.urgent_labels`. In `on`, `repo#13` is a repository of the track's owner and `#13` is in the track's own repository. After a run without rows, and without the setting, every reason starts a run.

  - The sub-issue list identifies items added or closed since the run ended. For newer updates, one GitHub GraphQL query per changed item reads comments and the body editor together, paging for long threads. A new comment or body edit by a person counts as `answered`. Bots, `authors` and the optional GitHub logins in `leads.builders` are excluded. A builder comment containing `<!-- shipru stopped-` counts as `sent_back`. Labels, links, pull requests and the lead's own changes do not trigger runs. An incomplete GitHub read fails the check and preserves the previous observations.
  - A plan may set `more: true` if the lead could plan more work now and ran out of room. When the host applies a plan with at least one action, this flag gives the next run the reason `more` with a null item. A plan with zero actions does the same unless the run itself started with `more` among its reasons. The flag stays in SQLite and is omitted from the host's result file.
  - If the host refuses any action in an applied plan, the next run gets the reason `refused` once with a null item, unless `refused` was the only reason for the run that made the plan.
  - An optional absolute `leads.live_path` names a JSON file such as `{"rows":[{"issues":["owner/repo#1"],"products":[{"product":"a","live_since":null}]}]}`. A closed item with products waits until every product across all matching rows has an ISO timestamp in `live_since`, then gives `live` once. This includes pending deployments first seen after a run ended. The watch keeps the item across runs and defers `empty` while it waits. After 48 hours on hold it gives `closed`. Items without products give `closed` immediately. A missing, unreadable or malformed file or one older than two hours logs `lead_live_unread` once per check. Existing holds remain and new closures give `closed`.
  - An optional absolute `leads.stuck_path` names a JSON file with a `stuck` array of `{item, state, hours, urgent}` entries. The writer decides when an item is stuck. An urgent entry for an open item triggers a run. Other entries join the next run. Each item and state is reported once until absent from a fresh list. A missing, malformed or unreadable file or one older than an hour logs one `lead_stuck_unread` warning and leaves other reasons active.
  - No open items gives `empty` once until the track has open items again. After 24 hours without a run, `daily` triggers even on a quiet track. These track-wide reasons have a null item.
- `node dist/cli.js lead settle --config <file> --fire <id>` is a person's word that a `delivery_unknown`, `silent` or running fire has ended, for example after archiving its session. It frees the lease. For a dated series, settling its latest fire also ends the series, even between runs.
- `node dist/cli.js lead list --config <file>` prints up to 50 recent fires, newest first, as JSON lines with their state and a final `lead_list` count, reading the database read-only without taking a lease.

A listed user can ask the agent in conversation to set one model for an `api` track. For example, `lead_model` with `{"action":"set","track":"example/project#7","model":"b"}` takes effect on that track's next run. The ID must appear in a fresh router catalog. An unknown ID or failed refresh returns `lead_model_unknown` and keeps the previous setting. Set `model` to `null` to use the agent's model again. Use `show` for one track or all tracks.

At the start of each run, a lead without its own model uses the saved App Home pick when the picker is enabled, otherwise `router.model`. A stored track list selects only its first ID. Enable the Home tab and subscribe to `app_home_opened` so listed users in the configured workspace and app can see the default and each track's setting, even without the picker. If a stored override is malformed, the run fails with `lead_models_invalid` instead of using the default. The fire records the answering model in `served` or the failed attempt in `tried`, even if a person settles the fire while the model is working. In that case the run does not hand the host a plan.

If the router or model is down, a lead retries the failed request for about four minutes on the same model. The run’s deadline still applies.

A lead run that ends `waiting` releases its lease and writes no plan. The command exits 0 and logs `lead_run_settled` with `outcome: waiting` and the error code. An approved start keeps all its remaining runs. The first `lead check` at least 30 minutes after the wait began can queue the same run number with the same reasons, even for a single approved run. Consecutive waits double the delay to one hour, two hours and then four hours, where it stays until that run succeeds.

**An `api` track** runs on this server. A start (by hand or approved) takes the lease and writes `start-<fire>.json` (`{fire, track}`) to `run.out_path`; a file that cannot be written frees the lease as `start_unwritten`. The host starts `node dist/cli.js lead run --config <file> --fire <id>` in its own container for each start file. The run sends the brief and `{track, fire, repos?, reasons}` to the model, whose bash sandbox reads with `bash.github_app`'s token and holds no write credential, writing only its own folder, `<run.workdir>/<fire>`. The brief should say what to plan, not how to format the reply. Do not restate the format or include a sample reply: Agens appends a **Reply format** section generated from the same Zod schema it uses to validate the JSON plan. Agens refuses a reply that fails validation or names a repository outside its scope (`lead_reply_invalid`), and logs `lead_reply_invalid` with up to 10 `path: code` lines naming why (for example `actions.0.body: invalid_type` or `actions.1.repo: other_repo`), never the reply text. If the fire was settled meanwhile (`lead_fire_settled`), no plan is written; otherwise the validated plan goes to `<fire>.json` in `run.out_path` for the host to apply. Agens applies nothing itself. A fire is run at most once: `lead run` first takes it, so a second start of the same fire is refused as `lead_run_held` and settles nothing, and setup errors fail the fire with their code. The run settles the fire even if the check had called it `silent`. A missing or changed brief fails it before any model call. A fire settled elsewhere meanwhile keeps its state, any written plan is removed, and the run logs `lead_run_unsettled`. `lead check` calls a run still going `timeout_s` plus 10 minutes after its start `silent`, keeping its lease. `lead run` logs `lead_run_started`, `lead_run_finished` and `lead_run_settled`.

For an API lead, copy the [example lead brief](examples/lead-brief.example.md) and add your own planning rules. Set `leads.run.brief_path` to your copy and `leads.run.brief_sha256` to its SHA-256 checksum.

Each claimed run also writes `trace-<fire>.jsonl.gz` to `leads.run.out_path`, including runs that wait or fail. Each line is an OTLP JSON `ResourceSpans` object. The first holds the `invoke_agent` span. API requests send its trace ID in `traceparent` and record a `chat` span per completed step with available token counts. A plan connector records one chat for the whole prompt and final text, without counts or trace propagation. Each `execute_tool` span records arguments and up to 256 KiB of result or the error class. Treat traces as private. They contain prompts and tool output even after Agens masks configured router and sandbox credentials, minted GitHub tokens and the Claude sign-in and cuts each run of 20 or more letters, digits, `-`, `_`, `+` and `=` that holds a digit to its first 6 characters. A write failure logs `lead_trace_failed` and leaves the result and status intact.

The plan’s top-level `repo`, if given, must match the track issue’s repository. Each action defaults to that repository and may specify it or one of `repos` in its own `repo`. For `blocked_by`, `by` names an issue in the action’s repository unless `by_repo` selects another of the track’s repositories.

`fire` and `check` exit 1 when a fire is unsettled, silent or unconfirmed, or a read fails. The exit status is the alert. Waiting for capacity and a confirmed refusal do not fail `check`. An unreachable routine host or a start file that cannot be written does. The log lines are `lead_fired`, `lead_fire_failed`, `lead_unreachable`, `lead_running`, `lead_ended`, `lead_silent`, `lead_fire_unsettled`, `lead_check_failed`, `lead_track_unlisted` and `lead_settled`, each with `fire` and `track`, and `lead_start_finished`, with the proposal, track, outcome and error. No prompt or comment text is logged.

## Run the image

A change to main that touches what the image is built from is tagged as the next patch version by [release.yml](.github/workflows/release.yml), which then starts the image build on that tag. Each `vX.Y.Z` tag publishes the image named by `IMAGE` in [the image workflow](.github/workflows/image.yml)'s `env` block. It is signed with Sigstore cosign (keyless) and carries SLSA build provenance. There is no `latest` tag: pin a digest, or resolve a version tag to its digest. Verify both before use, against the identity policy in that `env` block. The commands are in the workflow's header. The image runs as the `node` user and holds no config, role or credentials. Supply them at run time:

| Path in the container | Mount |
| --- | --- |
| `/etc/agent/config.json` | The config file, read-only. The default command is `serve --config /etc/agent/config.json`. |
| `/etc/agent/role/` | The role brief and optional policy file, read-only. Point `context_path` and `policy_context_path` here. |
| `/var/lib/agent/` | A persistent volume writable by `node`. Point `state_path`, `health_path` and `bash.workdir` (a subdirectory) here. |
| Credential files | Read-only files, such as a tmpfs. Set `NAME_FILE` to each file's path for every `*_env` credential. |

Run the container with a read-only root filesystem. `scripts/image-smoke.sh IMAGE` runs an image this way in script and serve mode against the fake router.

The image carries the ACP connector `krepis-agent` on the `node` user's PATH, at v0.59.433 of the [krepis](https://github.com/nousergon/krepis) release. `connector/package-lock.json` pins it and every dependency it pulls from npm, and the Containerfile's `KREPIS_AGENT_SHA256` pins the release tarball. To bump it, change the tag in `connector/package.json`, the sha256 and the lockfile (`npm install --package-lock-only` in `connector/`, with npm 11) in one change. It writes a temporary folder, so give the container a writable `/tmp`, such as a tmpfs.

Apache-2.0. See [architecture](ARCHITECTURE.md) and [contributing](CONTRIBUTING.md).

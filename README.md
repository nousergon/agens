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
| `wiki` | Optional `{repo_path, inbox_path, prompt_path, prompt_sha256, author}`. `repo_path` is a clone of the shared wiki repository with an upstream branch set; the repository is a config value (examples use `wiki-teammates`). This teammate's inbox is `inbox_path/<author>`, where `author` matches `^[a-z][a-z0-9-]*$`. `inbox_path` must resolve, through symlinks, to a path outside `repo_path`, because consolidation removes untracked files from the clone. The consolidation prompt is pinned like a job's. See [Shared wiki](#shared-wiki). |
| `thread_history.max_messages`, `thread_history.max_chars` | Optional. When set, a reply inside a thread also sends the thread's earlier messages to the model: those from this bot as assistant turns and those from allowed users as user turns. Messages from anyone else are never sent. The newest messages are kept within at most `max_messages` (1–200) and `max_chars` (1000–200000, counting only the earlier messages; the current message is limited separately to 20,000 bytes when it is admitted). When absent, only the current message is sent and Slack history is never read. A thread longer than 1,000 replies (5 pages of 200) cannot be read in full. If the thread cannot be read, the event fails with `thread_history_failed` and no reply is sent. Needs the history scopes above. |

Relative file paths resolve from the process's working directory.

### Scheduled posts

The agent posts unasked when an operator's scheduler runs the one-shot job command. Agens holds no schedule.

```sh
node dist/cli.js job --config /path/to/config.json --job weekly-report --run-id 2026-12-23
```

The command sends the job's pinned prompt as the only user turn, with the role as the system prompt, through the same router and `router.models` chain. An App Home pick is not applied: the command does not read the router's model list. It posts the reply as a new top-level message in the job's channel, as plain text escaped like a reply. `--run-id` (1–128 of `A-Za-z0-9:._-`) makes a run exactly-once: the database records `job:<name>:<run-id>`. A rerun with the same ID after a delivered post returns the recorded result and posts nothing. A rerun after a `failed` run, which always fails before any send, tries again. A crash during the send leaves `delivery_unknown`, and a run left `unfinished` by a stopped process stays so; neither is retried, so a retry never posts twice.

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

The database and outbox contain reply text. Keep them in an operator-controlled directory.

## Shared wiki

Teammates share one memory: a git repository of markdown pages. Each teammate adds notes to its own inbox, and a single consolidation command is the only writer of the pages.

### Notes

An inbox is a directory, `inbox_path/<author>`. A note is one file, `<stem>.json` with a stem of 1–64 of `A-Za-z0-9_-`, holding one fact:

```json
{"fact": "Deploys run at 09:00 UTC.", "source": "owner in Slack", "date": "2026-12-23"}
```

`fact` is one line of 1–1000 characters, `source` one line of 1–200 characters without `;`, `(` or `)`, and `date` is `YYYY-MM-DD`. The author is the inbox's name, never a field of the note. Write a note as Maildir delivers mail: write it under a name starting with `.`, then rename it into place, so the reader never sees half a note. `node dist/cli.js wiki note --config <file> --fact <text> --source <text> [--date YYYY-MM-DD]` does this, needs no credential, and logs `wiki_note_added` without the text. A later sandbox mounts the inbox directory writable. A file that does not parse is never merged or deleted.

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

### Consolidation

```sh
node dist/cli.js wiki consolidate --config /path/to/config.json --run-id 2026-12-23T09:00:00Z
```

Run it from the operator's scheduler when there are new notes, for example a systemd path unit with `PathChanged=` on each inbox plus a daily timer as a backstop. The command:

1. Takes an exclusive lock on `<repo_path>/.git/agens-wiki.lock`, a kernel advisory lock (SQLite's `fcntl` locking) that the kernel drops when the process exits, so a crash leaves no stale lock. If another run holds it, the command fails with `wiki_locked`.
2. Reads every inbox. With no readable note it exits 0, with no model call and no git command.
3. Fetches and resets the clone to its upstream branch, removing untracked files, so it edits a fresh copy of the remote.
4. For each inbox in name order, sends one model call through the router, with the pinned prompt as the system turn and, as data in the user turn, a JSON object: `author`, `today`, `page_limit_bytes`, `pages` (`name`, `description`, `bytes`, `facts`) and `notes` (`id`, `fact`, `source`, `date`). Each inbox runs through the same lifecycle as a job, claimed as `wiki:<author>:<run-id>`.
5. Accepts only a JSON reply of `{"pages": ["<name>"], "placements": [{"note", "page", "conflicts"}]}`. `pages` lists new page names. A new page's description is its name with hyphens as spaces; the model never writes a description, and the owner may edit it later. `conflicts` lists facts that the note disagrees with, each a position in that page's `facts` or the id of another note placed on the same page. The model never writes a fact line: each is written from its note, with the note's source, date and author. The new pages and the index are checked as the whole wiki would be after this inbox. A reply that is not such a plan, or fails the check, ends that inbox `failed` (error `router_request_failed`, cause `wiki_invalid_reply` or `wiki_check_failed`), and its edits and notes are left as they were.
6. Runs the check on the clone, then makes exactly one commit for the run, authored by `author`, and pushes it to the upstream branch with a normal push. One `git revert` undoes a run. Only then does it delete the notes it merged. If the check, the commit or the push fails, or the process stops before the push, nothing reaches the remote and the notes stay. An inbox's `delivered` record means only that its edits reached the working copy; the run's outcome is its exit status and `wiki_consolidate_finished`. A later run with the same run ID finds notes that main does not hold, marks that inbox's earlier record `failed` with error `wiki_not_pushed`, and merges them again.

A note that main already holds, left by a run that stopped after its push, is deleted without a model call. A note the model does not place stays for a later run. The command exits 0 only when every inbox with notes merged and any commit was pushed.

Git uses the credentials in the environment the operator gives it, such as `GIT_SSH_COMMAND` with a deploy key that can push only to this repository; Agens never reads key material. The repository should refuse force pushes and deletion of its main branch.

Logs carry no note or page text: `wiki_consolidate_started` (`run_id`, `inboxes`, `notes`), `wiki_merge_started` and `wiki_merge_finished` (`inbox`, `run_id`, `status`, `error`, `cause`), `wiki_check_finished` (`inbox`, `run_id`, `pages`, `failures`) and `wiki_consolidate_finished` (`run_id`, `status`, `commits`, `pending_notes`, `oldest_pending_seconds`). A freshness alarm reads `oldest_pending_seconds`: notes left unmerged, including unreadable ones, keep it rising.

The consolidation prompt is the operator's file. It describes the reply format above and how to choose a page. Pages link to other homes rather than copying them: plans and decisions in their own repository, settings in config, live state in databases. The wiki has no search; teammates read the index and open pages.

## Run the image

Each `vX.Y.Z` tag publishes the image named by `IMAGE` in [the release workflow](.github/workflows/image.yml)'s `env` block. It is signed with Sigstore cosign (keyless) and carries SLSA build provenance. There is no `latest` tag: pin a digest, or resolve a version tag to its digest. Verify both before use, against the identity policy in that `env` block. The commands are in the workflow's header. The image runs as the `node` user and holds no config, role or credentials. Supply them at run time:

| Path in the container | Mount |
| --- | --- |
| `/etc/agent/config.json` | The config file, read-only. The default command is `serve --config /etc/agent/config.json`. |
| `/etc/agent/role/` | The role brief and optional policy file, read-only. Point `context_path` and `policy_context_path` here. |
| `/var/lib/agent/` | A persistent volume writable by `node`. Point `state_path` and `health_path` here. |
| Credential files | Read-only files, such as a tmpfs. Set `NAME_FILE` to each file's path for every `*_env` credential. |

Run the container with a read-only root filesystem. `scripts/image-smoke.sh IMAGE` runs an image this way in script and serve mode against the fake router.

Apache-2.0. See [architecture](ARCHITECTURE.md) and [contributing](CONTRIBUTING.md).

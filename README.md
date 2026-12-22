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

Enable Socket Mode in your Slack app. Subscribe to `message.im` and `app_mention` and grant the bot the corresponding read scopes and `chat:write`. Supply the bot token and the app-level token through the configured environment variables. Invite the bot to each allowed channel. To let listed users pick the model from the agent's App Home tab, set `model_picker` and switch on three app settings: the Home tab (App Home), Interactivity (it runs over Socket Mode, so no request URL), and the `app_home_opened` bot event. No new OAuth scopes are needed. Run `node dist/cli.js serve --config /path/to/config.json`.

| Config field | Value |
| --- | --- |
| `workspace`, `app`, `bot_user` | Slack workspace, app and bot user IDs. |
| `users`, `channels` | Allowed user IDs and channel IDs. Supply at least one user. Channel IDs restrict channel mentions. |
| `context_path`, `context_sha256` | Role brief path and SHA-256 of the exact file. |
| `policy_context_path`, `policy_context_sha256` | Optional pinned policy file and SHA-256. Supply both to prepend it to the role. |
| `state_path` | Writable SQLite database path. Keep this across restarts. |
| `*_env` credentials | Each names an environment variable. When `NAME_FILE` is set, the value is read from that file instead (the Docker secrets convention), so it can live on a tmpfs rather than in the environment. |
| `health_path` | Optional. In serve mode, a JSON file replaced every 20 seconds with `updated` (epoch seconds), `connected` (Socket Mode), `inference_available` (the router lists models for this key), `jobs` (`delivered`; `failed` counts refused, undelivered and timed-out replies) and `model` (`active` and its `source`, `pick` or `config`). A supervisor treats a stale file as down. |
| `router.base_url`, `router.key_env`, `router.models` | OpenAI-compatible API base URL, environment variable with the instance key, and ordered model IDs. Supply at least one ID. Subsequent IDs are sent as LiteLLM fallbacks. Use HTTPS for remote routers. |
| `model_picker` | Optional `{choosers, models}`. Each chooser must be in `users` and each model in `router.models`. A chooser's pick in the App Home dropdown is stored in the database and leads the next request's chain, with the other configured models as fallbacks. A pick no longer listed is ignored. |
| `slack.bot_token_env`, `slack.app_token_env` | Token environment variable names for Socket Mode. |

Relative file paths resolve from the process's working directory. The database and outbox contain reply text. Keep them in an operator-controlled directory.

Apache-2.0. See [architecture](ARCHITECTURE.md) and [contributing](CONTRIBUTING.md).

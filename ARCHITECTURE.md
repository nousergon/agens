# Architecture

Both entrypoints pass Slack Events API envelopes through the same admission, event state and reply lifecycle. Script mode constructs the envelopes and writes to a local outbox. The job command sends a pinned prompt through the same lifecycle, keyed by job name and run ID, and posts the reply top-level. Wiki consolidation sends each inbox through it too, keyed by inbox and run ID.

| Module | Responsibility |
| --- | --- |
| `cli.ts` | Parse arguments and connect the selected transport (or the model check) to the runtime. Hand `wiki` commands to `wiki.ts`. Refuse to start any model-calling command that can read the write token. Exit 1 from the job or wiki command unless it succeeded. Log a failed command or an escaped error through `failure()` and exit 1, so a supervisor restarts the process. |
| `config.ts` | Validate configuration, resolve credentials by name and verify role files before use. |
| `events.ts` | Admit authorized Slack envelopes, recording the message's own timestamp and whether it was posted in a thread, and build plain-text thread replies. |
| `state.ts` | Store one durable record per Slack event ID or job run, and the current model pick. |
| `runtime.ts` | Run the shared lifecycle for events and jobs: claim, prepare the turns or fail closed, one model call, delivery transitions and structured outcome logs. Coordinate event processing, and offer the event's proposals after it. When `thread_history` is set, read a threaded event's earlier turns before the model call, and fail the event closed if the read fails. |
| `router.ts` | Read the router's model list for this key, order the model chain from the pick and config, run the reply through the AI SDK (the role, the conversation's turns and fallbacks, with the bash tool for up to `max_steps` requests when configured), fail with `tool_step_limit` when the last request still asks for a tool, and return the served model, step count and router diagnostics. |
| `bash.ts` | Start the sandbox at launch and refuse the start if it cannot isolate a probe command; run each `bash` call in it with the configured environment, timeout, memory and 16 KiB output caps; log one `tool_call` line per call without the command or its output. |
| `metrics.ts` | Run one read-only SQL statement per `metrics` call in this process, bound its time and size, and return the rows or a refusal the model can act on. |
| `eval.ts` | Validate a question file, ask each question through the router and bash loop once per model with no fallbacks, check each reply, and write the result table. Never touches Slack or state. |
| `job.ts` | Resolve a configured job and its pinned prompt, refuse a channel whose members are not all this bot and allowed users, and run one post per job name and run ID. |
| `github.ts` | Exchange the GitHub App's key for a short-lived token with read permissions only, for the sandbox. |
| `health.ts` | Publish the instance's liveness, Slack connection, router reachability, job counts and active model on a schedule. |
| `slack.ts` | Bind Bolt Socket Mode listeners and Slack delivery, serve the App Home model picker and pass Approve card clicks to `approve.ts`. Read a thread's earlier messages from this bot and allowed users within the configured caps. Read a channel's members and post a job's reply through the Web API. Reduce Slack client errors to fixed codes. |
| `proposal.ts` | The closed schema of proposable actions, reading and removing a conversation's proposal files, and the proposal store with its frozen content and one-shot transitions. |
| `approve.ts` | Render an Approve card from a stored proposal, store each new proposal and approve a track inbox comment unattended, post every missing card at intake, at start and on an interval with backoff, and decide a click. |
| `act.ts` | The executor: expire undecided proposals, perform each approved one at most once through GitHub's REST API, and show the outcome on its card. The only reader of the write token. |
| `errors.ts` | Own the fixed error codes, the recognised diagnostic values and the only error fields a log line may carry. |
| `wiki.ts` | Add a note to this teammate's inbox. Consolidate the shared wiki: lock, start from the remote branch, one model call per inbox through the shared lifecycle, write fact lines from the notes themselves, check, one commit and push per run, then delete the merged notes. |
| `wiki-check.ts` | Parse and render pages and check the wiki's rules without a model, naming each failure by a fixed code. |
| `script.ts` | Read script events, write the local outbox and produce the result contract. |

The SQLite primary key makes a claim atomic across processes. The runtime persists delivery uncertainty before calling Slack. A redelivery returns the recorded result and never sends a second reply. A crash before delivery leaves an unfinished event. A crash during delivery leaves an unknown outcome for inspection. Give each instance a persistent database on a local filesystem.

## Bash sandbox

`bash.ts` hides the mechanism behind an `Executor` (`run(command, signal, event_id)`, `close()`), so tests use a fake and two tests run the real sandbox where the host allows it. The mechanism is [Anthropic's sandbox-runtime](https://github.com/anthropics/sandbox-runtime), in process: it wraps each call in bubblewrap (user, PID, mount and network namespaces, a fresh `/proc`) with a seccomp filter, and its proxy is the sandbox's only way out. It admits `allow_hosts` on port 443 (default deny), refuses names that resolve to private or local addresses, and dials directly; an agent with its own `HTTPS_PROXY` is refused at start, because the runtime checks no address on a forwarded connection. The runtime records each refusal under the call's random key, and `bash.ts` logs it with the call's event. That proxy is the sandbox egress proxy: the standard one, living in agens, with its allow-list in the agent's config. No separate proxy service exists. The read policy denies `/` and re-allows `read_paths`, the workdir, the runtime's helper and its two proxy sockets, then hides the runtime's own files, the config, role and prompt files and their directories again. Considered and rejected: a sidecar container per agent with an exec server on a shared socket (a second container and a protocol and server of our own per agent, with the allow-list proxy still to provide), and Podman inside the agent's container (device, sub-UID and storage setup, and a far broader power for the agent process). The comparison is in the README's [Bash tool](README.md#bash-tool) section.

## Metrics tool

`metrics.ts` runs the query in the agent process with [node-postgres](https://node-postgres.com), so the database login stays out of the sandbox, like the GitHub App's key. Considered and rejected: `psql` or an HTTPS SQL endpoint from inside the sandbox (the login would sit where the model's commands run, and the sandbox's proxy carries port 443 only); a Postgres MCP server beside each agent (a second process and protocol to run for one call, with its bounds still to check); and the dashboard's own query API (a second sign-in in front of the same tables).

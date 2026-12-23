# Architecture

Both entrypoints pass Slack Events API envelopes through the same admission, event state and reply lifecycle. Script mode constructs the envelopes and writes to a local outbox. The job command sends a pinned prompt through the same lifecycle, keyed by job name and run ID, and posts the reply top-level.

| Module | Responsibility |
| --- | --- |
| `cli.ts` | Parse arguments and connect the selected transport (or the model check) to the runtime. Exit 1 from the job command unless its post is delivered. Log a failed command or an escaped error through `failure()` and exit 1, so a supervisor restarts the process. |
| `config.ts` | Validate configuration, resolve credentials by name and verify role files before use. |
| `events.ts` | Admit authorized Slack envelopes, recording the message's own timestamp and whether it was posted in a thread, and build plain-text thread replies. |
| `state.ts` | Store one durable record per Slack event ID or job run, and the current model pick. |
| `runtime.ts` | Run the shared lifecycle for events and jobs: claim, prepare the turns or fail closed, one model call, delivery transitions and structured outcome logs. Coordinate event processing. When `thread_history` is set, read a threaded event's earlier turns before the model call, and fail the event closed if the read fails. |
| `router.ts` | Read the router's model list for this key, order the model chain from the pick and config, run the reply through the AI SDK (the role, the conversation's turns and fallbacks, with the bash tool for up to `max_steps` requests when configured), fail with `tool_step_limit` when the last request still asks for a tool, and return the served model, step count and router diagnostics. |
| `bash.ts` | Start the sandbox at launch and refuse the start if it cannot isolate a probe command; run each `bash` call in it with the configured environment, timeout, memory and 16 KiB output caps; log one `tool_call` line per call without the command or its output. |
| `eval.ts` | Validate a question file, ask each question through the router and bash loop once per model with no fallbacks, check each reply, and write the result table. Never touches Slack or state. |
| `job.ts` | Resolve a configured job and its pinned prompt, refuse a channel whose members are not all this bot and allowed users, and run one post per job name and run ID. |
| `health.ts` | Publish the instance's liveness, Slack connection, router reachability, job counts and active model on a schedule. |
| `slack.ts` | Bind Bolt Socket Mode listeners and Slack delivery, and serve the App Home model picker. Read a thread's earlier messages from this bot and allowed users within the configured caps. Read a channel's members and post a job's reply through the Web API. Reduce Slack client errors to fixed codes. |
| `errors.ts` | Own the fixed error codes, the recognised diagnostic values and the only error fields a log line may carry. |
| `script.ts` | Read script events, write the local outbox and produce the result contract. |

The SQLite primary key makes a claim atomic across processes. The runtime persists delivery uncertainty before calling Slack. A redelivery returns the recorded result and never sends a second reply. A crash before delivery leaves an unfinished event. A crash during delivery leaves an unknown outcome for inspection. Give each instance a persistent database on a local filesystem.

## Bash sandbox

`bash.ts` hides the mechanism behind an `Executor` (`run(command, signal)`, `close()`), so tests use a fake and two tests run the real sandbox where the host allows it. The mechanism is [Anthropic's sandbox-runtime](https://github.com/anthropics/sandbox-runtime), in process: it wraps each call in bubblewrap (user, PID, mount and network namespaces, a fresh `/proc`) with a seccomp filter, and its proxy is the sandbox's only way out. It admits `allow_hosts` (default deny), logs each refusal, and refuses names that resolve to private or local addresses. It dials directly, or through the agent's own `HTTPS_PROXY` when one is set. That proxy is the sandbox egress proxy: the standard one, living in agens, with its allow-list in the agent's config. No separate proxy service exists. The read policy denies `/` and re-allows `read_paths`, the workdir, the runtime's helper and its two proxy sockets, then hides the runtime's own files again. Considered and rejected: a sidecar container per agent with an exec server on a shared socket (a second container and a protocol and server of our own per agent, with the allow-list proxy still to provide), and Podman inside the agent's container (device, sub-UID and storage setup, and a far broader power for the agent process). The comparison is in the README's [Bash tool](README.md#bash-tool) section.

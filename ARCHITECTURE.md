# Architecture

Both entrypoints pass Slack Events API envelopes through the same admission, event state and reply lifecycle. Script mode constructs the envelopes and writes to a local outbox.

| Module | Responsibility |
| --- | --- |
| `cli.ts` | Parse arguments and connect the selected transport to the runtime. Log a failed command or an escaped error through `failure()` and exit 1, so a supervisor restarts the process. |
| `config.ts` | Validate configuration, resolve credentials by name and verify role files before use. |
| `events.ts` | Admit authorized Slack envelopes and build plain-text thread replies. |
| `state.ts` | Store one durable event record per Slack event ID. |
| `runtime.ts` | Coordinate event processing, delivery transitions and structured outcome logs. |
| `router.ts` | Send a chat completion using the configured model ID and fallbacks. Return the served model and router diagnostics. |
| `health.ts` | Publish the instance's liveness, Slack connection, router reachability and job counts on a schedule. |
| `slack.ts` | Bind Bolt Socket Mode listeners and Slack delivery. Reduce Slack client errors to fixed codes. |
| `errors.ts` | Own the fixed error codes, the recognised diagnostic values and the only error fields a log line may carry. |
| `script.ts` | Read script events, write the local outbox and produce the result contract. |

The SQLite primary key makes a claim atomic across processes. The runtime persists delivery uncertainty before calling Slack. A redelivery returns the recorded result and never sends a second reply. A crash before delivery leaves an unfinished event. A crash during delivery leaves an unknown outcome for inspection. Give each instance a persistent database on a local filesystem.

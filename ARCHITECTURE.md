# Architecture

Both entrypoints pass Slack Events API envelopes through the same admission, event state and reply lifecycle. Script mode constructs the envelopes and writes to a local outbox.

| Module | Responsibility |
| --- | --- |
| `cli.ts` | Parse arguments and connect the selected transport to the runtime. Log a failed command or an escaped error through `failure()` and exit 1, so a supervisor restarts the process. |
| `config.ts` | Validate configuration, resolve credentials by name and verify role files before use. |
| `events.ts` | Admit authorized Slack envelopes and build plain-text thread replies. |
| `state.ts` | Store one durable event record per Slack event ID, and the current model pick. |
| `runtime.ts` | Coordinate event processing, delivery transitions and structured outcome logs. |
| `router.ts` | Read the router's model list for this key, order the model chain from the pick and config, send a chat completion with fallbacks, and return the served model and router diagnostics. |
| `health.ts` | Publish the instance's liveness, Slack connection, router reachability, job counts and active model on a schedule. |
| `slack.ts` | Bind Bolt Socket Mode listeners and Slack delivery, and serve the App Home model picker. Reduce Slack client errors to fixed codes. |
| `errors.ts` | Own the fixed error codes, the recognised diagnostic values and the only error fields a log line may carry. |
| `script.ts` | Read script events, write the local outbox and produce the result contract. |

The SQLite primary key makes a claim atomic across processes. The runtime persists delivery uncertainty before calling Slack. A redelivery returns the recorded result and never sends a second reply. A crash before delivery leaves an unfinished event. A crash during delivery leaves an unknown outcome for inspection. Give each instance a persistent database on a local filesystem.

# Architecture

Both entrypoints pass Slack Events API envelopes through the same admission, event state and reply lifecycle. Script mode constructs the envelopes and writes to a local outbox.

| Module | Responsibility |
| --- | --- |
| `cli.ts` | Parse arguments, connect the selected transport to the runtime, and run the operator's filing clear. |
| `log.ts` | The shared structured logger. |
| `config.ts` | Validate configuration, resolve credentials by name and verify role files before use. |
| `events.ts` | Admit authorized Slack envelopes and build plain-text thread replies. |
| `state.ts` | Store one durable event record per Slack event ID and one filing claim per repository and normalized title. |
| `runtime.ts` | Coordinate event processing, delivery transitions and structured outcome logs. |
| `filing.ts` | Parse an explicit filing ask, claim its title, check its guards against GitHub and file the issue at most once, or name the refusal reason or the unknown outcome. |
| `router.ts` | Send a chat completion using the configured model ID and fallbacks. Return the served model and router diagnostics. |
| `slack.ts` | Bind Bolt Socket Mode listeners and Slack delivery. |
| `script.ts` | Read script events, write the local outbox and produce the result contract. |

The SQLite primary key makes a claim atomic across processes. The runtime persists delivery uncertainty before calling Slack. A redelivery returns the recorded result and never sends a second reply or files a second issue. A crash before delivery leaves an unfinished event. A crash during delivery leaves an unknown outcome for inspection. Give each instance a persistent database on a local filesystem.

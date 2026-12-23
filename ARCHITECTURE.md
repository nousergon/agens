# Architecture

Both entrypoints pass Slack Events API envelopes through the same admission, event state and reply lifecycle. Script mode constructs the envelopes and writes to a local outbox. The job command sends a pinned prompt through the same lifecycle, keyed by job name and run ID, and posts the reply top-level.

| Module | Responsibility |
| --- | --- |
| `cli.ts` | Parse arguments and connect the selected transport to the runtime. Refuse to start any model-calling command that holds the write token. Exit 1 from the job command unless its post is delivered. Log a failed command or an escaped error through `failure()` and exit 1, so a supervisor restarts the process. |
| `config.ts` | Validate configuration, resolve credentials by name and verify role files before use. |
| `events.ts` | Admit authorized Slack envelopes, recording the message's own timestamp and whether it was posted in a thread, and build plain-text thread replies. |
| `state.ts` | Store one durable record per Slack event ID or job run, and the current model pick. |
| `runtime.ts` | Run the shared lifecycle for events and jobs: claim, prepare the turns or fail closed, one model call, delivery transitions and structured outcome logs. Coordinate event processing, and offer the event's proposals after it. When `thread_history` is set, read a threaded event's earlier turns before the model call, and fail the event closed if the read fails. |
| `router.ts` | Read the router's model list for this key, order the model chain from the pick and config, send a chat completion of the role and the conversation's turns with fallbacks, and return the served model and router diagnostics. |
| `job.ts` | Resolve a configured job and its pinned prompt, refuse a channel whose members are not all this bot and allowed users, and run one post per job name and run ID. |
| `health.ts` | Publish the instance's liveness, Slack connection, router reachability, job counts and active model on a schedule. |
| `slack.ts` | Bind Bolt Socket Mode listeners and Slack delivery, serve the App Home model picker and pass Approve card clicks to `approve.ts`. Read a thread's earlier messages from this bot and allowed users within the configured caps. Read a channel's members and post a job's reply through the Web API. Reduce Slack client errors to fixed codes. |
| `proposal.ts` | The closed schema of proposable actions, reading and removing a conversation's proposal files, and the proposal store with its frozen content and one-shot transitions. |
| `approve.ts` | Render an Approve card from a stored proposal, store each new proposal and approve a track inbox comment unattended, post every missing card at intake, at start and on an interval with backoff, and decide a click. |
| `act.ts` | The executor: expire undecided proposals, perform each approved one at most once through GitHub's REST API, and show the outcome on its card. The only reader of the write token. |
| `errors.ts` | Own the fixed error codes, the recognised diagnostic values and the only error fields a log line may carry. |
| `script.ts` | Read script events, write the local outbox and produce the result contract. |

The SQLite primary key makes a claim atomic across processes. The runtime persists delivery uncertainty before calling Slack. A redelivery returns the recorded result and never sends a second reply. A crash before delivery leaves an unfinished event. A crash during delivery leaves an unknown outcome for inspection. Give each instance a persistent database on a local filesystem.

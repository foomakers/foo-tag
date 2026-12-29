# ADR-025 — A sandbox outlives its run

## Status

Accepted in story [#165](https://github.com/foomakers/foo-tag/issues/165). Amends [ADR-003](./adr-003-sandbox-isolation.md) (one container per sandbox), [ADR-004](./adr-004-sandbox-provider-abstraction.md) (what a start and a result carry), [ADR-005](./adr-005-pi-model-transport.md) (one model socket serves the runs of a container, one at a time), [ADR-012](./adr-012-ec2-runner-docker-pi.md) (when the runner powers off), [ADR-021](./adr-021-sandbox-start-from-environment.md) (later runs of a thread), [ADR-022](./adr-022-connectors-in-sandboxes.md) (socket lifetime) and [ADR-023](./adr-023-plugins-second-skill-source.md) (refreshing the read-only mount).

## Date

2026-12-24

## Context

Each run got a new sandbox. A second request in a thread lost the files of the first, and the agent knew nothing of the thread. Keeping a sandbox costs money only on pi, where the EC2 runner stays on: Anthropic bills a session while it is `running`. We want to pay only while work happens and still continue the work.

## Options Considered

- **pi between runs**: stop the container and start it again, or keep it running without processes. A restart empties `/tmp`, so the setup script would have to run twice. Chosen: keep it running.
- **pi's memory**: save its session files, or tell the restarted pi what the thread said. Chosen: tell it. The same text serves a new sandbox, and no conversation is stored inside the container.
- **Who owns the timer**: the runner loop, or the docker-pi provider. Chosen: the provider, so the host and the runner behave alike.
- **Managed Agents availability**: ask the API first, or send the request. Chosen: send it. The one limit Anthropic publishes, 30 days for a session's files, is checked before.

## Decision

[ADR-024](./adr-024-agents-plugin-model.md) keeps Claude Code outside session reuse. Each Claude Code request starts a new container that stops with the run. It receives no Connector grants or plugin mounts.

- **Record**: one `ThreadSandbox` per thread in the execution store: container or session, state, times, start snapshot, cursor, latest results. It says `active` from the start of a run until its end is recorded. A run that never ends therefore leaves nothing to continue.
- **pi**: after a completed or failed run the container waits for the environment's `autoStopMinutes`: 0–240, 30 when unset, read at the start of the sandbox. 0 or no environment ends it with its run. Every process but the container's first is killed when the run ends. The next run gets a new pi in the same container, under the isolation checks of a first start. The setup script does not run again: an edited script or variable reaches the thread's next sandbox, a changed model or effort its next run.
- **No capability while idle**: the run capability and the model lease end with the run. The container's mounts are fixed, so its model and Connector sockets stay open and refuse every request until the next run brings new tokens. Each run binds the Connector grant to its requester and records writes under its own run ID, including after a Lambda handover.
- **Plugins**: after pi stops, the host clears the read-only plugin mount. Before restarting pi it copies the current selection at the requested pins. The workspace and its repository skills stay in place. Managed Agents keeps the skill versions of the session.
- **Cap**: at most four containers, waiting ones included. A start at the cap stops the one idle for longest. A running one is never stopped for a start.
- **Power-off**: a waiting container counts as live. `idleStopMinutes` starts when the last one stops, and keeps its value.
- **Managed Agents**: the next request goes to the same session, read from the stored cursor, as a run with its own id. A session that refuses it (400, 404, 409, 410), is older than 30 days, or whose last run failed or was stopped is replaced. Other errors keep the "sandbox unavailable" reply and the session.
- **New sandbox**: the thread's repository and locked environment, at the commit resolved at the start, with the thread context: accepted requests and run results, newest first up to 12,000 characters, quoted as untrusted content. No channel history is read.
- **Restore line**: the progress message starts with the resumed session or the commit of the new sandbox. A thread's first sandbox and a reused pi container show none.
- **Commands**: `stop`, `close` and `redo` end an idle sandbox. `stop` between runs sets no block.
- **Serverless**: a request that arrives while a run is handed over between invocations is refused as not ready: one sandbox per thread. The worker sends the context with a pi request; the runner owns the pi records.
- **Skills** (`run <skill>`) keep a sandbox of their own that ends with the run.

## Consequences

- The runner stays on up to `autoStopMinutes` plus `idleStopMinutes` after the last run (35 minutes by default, 5 before). Auto-stop 0 restores the previous cost.
- A container of a crashed or redeployed service is removed at the next start of the service, from its record. Its workspace directory stays in the temporary directory.
- A session keeps the repository grant it was opened with, which expires within an hour: a later `git fetch` inside it can fail.
- [ADR-027](./adr-027-named-sandbox-patches.md) adds verified named patches when a sandbox stops. A member requests restore explicitly.
- Run results are stored with the thread's record: the last five, up to 4,000 characters each.
- Anthropic does not document the status of a refused session. A wrong guess costs one failed request: any other status leaves the session for a retry.
- Rollback: set auto-stop to 0 on every pi environment. Before going back to an older version, remove the field from the stored environments: its strict schema refuses them ([runbook §7.1](../../../../docs/runbook-deploy.md)).
- Exercised: real Docker and pi 1.4.0 with a scripted model, DynamoDB Local, a simulated Managed Agents API. Unverified: real AWS and live Anthropic sessions.

## Adoption Impact

- [Sandbox providers](../architecture.md#sandbox-providers), [Execution and isolation](../infrastructure.md#execution-and-isolation)
- [Session](../boundedcontext/session.md) and [execution](../boundedcontext/execution.md) contexts, [ux-ui.md](../ux-ui.md)
- [Deploy runbook §7.1](../../../../docs/runbook-deploy.md)

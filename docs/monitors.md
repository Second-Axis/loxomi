# Monitors

A monitor is an agent's own scheduled wakeup, such as "every 5 hours, check CI". Agents create and manage monitors with the `monitors` tool. The host wakes the agent on schedule whichever model provider runs it. The code is in [monitors.ts](../packages/cli/src/monitors.ts), and the host wiring is in [roles.ts](../packages/cli/src/roles.ts).

Monitors apply on the running host. Each one is a row in `monitors.db`, and every host tick reads the rows that are due. A monitor that is created, changed, paused, resumed or removed takes effect at the next tick, within 5 seconds, through the `monitors` tool, `factory_spawn` or the owner routes. Nothing about monitors needs a restart. The owner's rule (2026-12-22) is that LM restarts only for updates, and every factory agent's instructions say so.

## The tool

One tool, `monitors`, with an `action`:

| Action | Input | Result |
| --- | --- | --- |
| `list` | | `{monitors}`, this agent's own |
| `create` | `reason`, plus either `every` (`"5h"`, `"90m"`, `"1d"`, `"2h30m"`) or `at` (ISO time) | `{monitor}` |
| `update` | `id`, plus `reason` and/or a new `every` or `at`; optional `revision` | `{monitor}` |
| `pause` / `resume` | `id`; optional `revision` | `{monitor}` |
| `remove` | `id` | `{removed}` |

The worker is the verified session's agent and never comes from input. Another agent's monitor ID returns `not_found`, and a call from any other session is denied. Each monitor stores its `initiator`: the verified person whose work created it. Its wakes run for that person ([factory-task-queue.md](factory-task-queue.md#initiator)). Only owner-initiated work can create or change monitors. A turn requested by a Factory member, or an agent turn delivering a member's work or work with no known initiator, is denied. Members can still list them.

Limits:
- `every` must be between 1 minute and 30 days. The tools show this as `every ("1m", "5h", "90m", "1d"; 1 minute to 30 days)`, and `factory_spawn` shows `every ("1m", "6h", "1d"; 1 minute to 30 days)`. A shorter interval is refused with "Monitors run between every minute and every 30 days."
- `at` must be in the future and at most a year ahead.
- An agent can have up to 10 monitors.
- A reason can be up to 500 characters.
- At most half the parallel workers (4 by default) run checks at once. The rest stay due, longest waiting first, so many agents never all start together.

An agent can also create another agent together with its monitors, using `factory_spawn` ([factory.md](factory.md#setup)). A coordinator, whose role only delegates, has no `monitors` tool: it schedules a check this way, and the new agent changes or removes its own monitors. The first check of such an agent runs right away. The host itself creates one monitor, the setup agent's review every 14 days. All others exist only once an agent creates them. Creating one asks the owner for nothing, since only the owner's own work can do it.

## Wakes

The host tick runs every 5 seconds. It queues one job per due monitor on the worker's own durable job queue. Each job has:
- sender `{kind: "agent", id: "monitor:<worker>"}`
- delivery key `monitor:<id>:<dueAt>`
- the reason as its text, with the closing lines of the monitor's last 5 checks

Each check starts in a clean conversation, so the agent's earlier checks and chat do not fill its context. The closing lines let it compare with last time.

A check runs as the owner's own work: it can use the Queue tools and the coding tools the agent has in any other turn.

Only that worker wakes, as a normal verified job that is accepted like the existing `timer:` wake. A retry, or a restart between queueing and recording, finds the same key, so nothing is queued twice.

| At the due time | Effect |
| --- | --- |
| Worker idle | Wake queued. `lastOutcome: ok` |
| This monitor's previous check still queued or running | No job. `skipped_busy` with reason `previous check still running`, and the next wake moves on |
| Worker running, or with queued or steering jobs | No job. `skipped_busy` with reason `agent busy with other work`, and the next wake moves on |
| Worker paused | No job. `skipped_paused` |
| Worker not registered | Left due until the worker exists again |
| Inbox full | `failed`, retried at the next interval |

Wakes never stack up, and a check never overlaps the same monitor's previous check. A 1-minute monitor whose check takes 90 seconds skips the tick that falls due while it runs and wakes at the next one. Each decision is kept in `recentOutcomes` (the last 10, newest last), so a skipped tick stays visible after later wakes. A recurring monitor keeps its original phase. After a host outage of any length it wakes once, then continues from the next time on its phase. A one-shot monitor waits for a busy or paused worker, wakes once, and is then marked completed and leaves the list. Several monitors of one idle worker that fall due together each queue a job, and the jobs run one after another.

Privacy: a monitor wake is an agent-sender job, so with the Queue-only change (#397) it is an `internal` input, and its turn is hidden from the owner's chat with the rest of the machine traffic. On hosts without that change, a monitor wake shows in the agent's own conversation the same way a `timer:` wake does.

## Cost of short intervals

Each wake that runs is one full agent turn in a clean conversation, on the account of the person who set it up. A 1-minute monitor on an idle agent is up to 60 turns an hour and 1,440 a day. A 15-minute monitor is up to 96 a day, and an hourly one 24. An agent can keep 10 monitors, so one agent could reach 14,400 turns a day. The host starts at most half the parallel workers' checks at once (4 by default), and the rest wait. Skipped ticks cost nothing. For a cheap poll every minute, keep the check short: the agent reads one thing, says "nothing new" in one line and stops.

## Owner view

These routes require the owner bearer:
- `GET /agents/:name/monitors` returns `{version: 1, monitors: [Monitor & {caps}]}`. It returns 404 `agent_not_found` for an unknown agent.
- `PATCH /agents/:name/monitors/:id` takes `{paused, revision?}`. A wrong revision returns 409 `stale`.
- `DELETE /agents/:name/monitors/:id` returns `{removed}`.

Responses are `no-store`. The UI does not create or edit monitors.

A `Monitor` has these fields:
- `id`, `worker`, `reason`
- `schedule`: `{kind: "every", everyMs}` or `{kind: "once", at}`
- `scheduleText`, for example `"Every 5 hours"`
- `state`: `active` or `paused`
- `nextWakeAt`: null while paused
- `lastWakeAt`, `lastOutcome: {at, status, reason?}`
- `recentOutcomes`: the last 10 wake decisions in the same shape, newest last. Hosts from before this field omit it.
- `createdBy: {kind, id}`, `createdAt`, `updatedAt`, `revision`

Times are epoch milliseconds.

## Storage and undo

Monitors live in `monitors.db` next to `agents.db` in the workspace's private agent directory. The nullable `initiator` column is added on open. A monitor created by an older host gets the initiator of its creator (a user) or of the turn that created it, proven from host history. One that cannot be proven is paused and kept with the reason, and the owner resuming it adopts it ([factory-task-queue.md](factory-task-queue.md#upgrade-rows-from-before-the-initiator-existed)). The nullable `notes` column, also added on open, keeps those closing lines. The nullable `recent` column, added on open the same way, keeps `recentOutcomes`. To undo, revert the commit. Deleting `monitors.db` removes every monitor, and the job queue and other agent state are unaffected.

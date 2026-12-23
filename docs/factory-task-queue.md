# Shared Factory task queue

Each Factory has one shared task queue. It lives in the Factory's existing `factory.db` and extends the legacy `tasks`, `events` and `cursors` records in place ([queue.ts](../packages/core/src/factory/queue.ts), [runtime.ts](../packages/core/src/factory/runtime.ts)). Every worker, including the Orchestrator, has the same queue rights. Routing preferences come from prompts only.

## Record

| Field | Meaning |
| --- | --- |
| `id` | Task id. It shares the event id space, so legacy `factory_send kind:"assign"` ids and queue ids never collide |
| `revision` | Increments on every activity entry |
| `title` | A short outcome. Given at creation (one line, capped at 120 characters) or derived: the request's first non-empty line, whitespace collapsed, at most 120 characters with "…". A retitle sets it (5–120 characters) and never changes the request text. An agent must name the outcome in at most 60 characters whenever it creates, assigns, dispatches or retitles work. Without a title, only a first line that short is accepted |
| `titleSource` | `explicit` (given or retitled) or `derived`. Stored in nullable `title_source`. On upgrade a row is `explicit` only if neither the current nor the earlier 80-character derivation produces its title; a derived one is re-derived under the 120-character rule |
| `assignee` | Worker id or `null` (backlog) |
| `requester` | Principal that created it: `{kind:"user", id, name?}` or `{kind:"agent", id}` |
| `participants` | Workers who touched or were addressed on the task |
| `status` | `queued`, `in_progress`, `blocked`, `in_review`, `done`, `paused`, or historical `cancelled` (terminal) |
| `legacyState` | The five-state value older consumers read (`queued`, `accepted`, `blocked`, `completed`, `cancelled`) |
| `needsOwner` | Set explicitly, by the owner or by an agent that reports to no one (the coordinator). Any other agent is refused and marks the task blocked with its question for the coordinator. Nobody can set it with `--benchmark`. Cleared by the next status change |
| `blocker` | While `blocked` or `paused`: the first sentence (at most 200 characters) of the note or result that came with that status change, else `null`. Set on the change (Queue update, unattributed hold, legacy `factory_update`), cleared by any other status. Stored in nullable `blocker`; on upgrade each blocked or paused row is backfilled once from its latest note or result |
| `waitingFor` | While `blocked` or `paused`: the ids of the tasks it waits for, when `factory_task_update` named them (up to 20, same Factory). Absent otherwise. Cleared by any status change. Stored in nullable `waiting_for` |
| `urgency` | `urgent`, `high`, `normal` (default), `low`. Sorting only, never a gate |
| `tags` | Up to 20 lowercase tags |
| `parent`, `children`, `related` | Linked split and related tasks. Set at creation, or later by the owner (`PATCH {parent, related}`) or a coordinator agent (`factory_task_update`, `parent: 0` clears). Same Factory only, no self-links, no cycle in the parent chain, a task is either the parent or related, and `related` (the full set) holds at most 20. A change records `linked {parent?, related?}` and wakes no one. A coordinator creating work that serves an owner request passes `parent` (stated in `factory_task_create`) |
| `source` | `chat`, `member`, `api` or `agent` |
| `visibility` | `private` (default) or `team` |
| `request` | Verbatim text and author, preserved exactly |
| `activity` | Ordered history: `created`, `status`, `assigned`, `urgency`, `tags`, `note`, `message`, `steer`, `result`, `delegated`, `needs_owner`, `retitled` (`from`, `to`), `linked` (`parent`, `related`) |
| `result` | Latest result text, author and time |

Older databases migrate on open: columns are added and the queue view is derived from each legacy row once. Reopening is idempotent.

## Ingress

| Path | What is persisted before delivery |
| --- | --- |
| Owner chat to any worker (`/session/:id/message`, `lm attach`, `lm send`) → `Roles.ownerMessage` | A normal inbox job or steering input. This does not write to the task queue. |
| Scripted benchmark intake | The original task per request or a steer on the open task, for reproducibility |
| Member job `POST /factories/:id/jobs` → `Roles.memberJob` | A new task, `source: "member"`. A full inbox still returns 503 and creates nothing |
| Human API `POST /factories/:id/tasks` | A new task. With an assignee, the requester's own job is delivered |
| `factory_send kind:"assign"` | Legacy task row plus queue fields |
| `factory_task_create` | A new task, optionally a linked child |
| `factory_dispatch` | A batch of independent, titled outcome tasks with history, coordination instructions, acceptance criteria, assignment receipts and one request key |

See [batch dispatch](lm-self-build.md#batch-dispatch-and-silent-workers) for the scheduling and recovery contract. The one-minute idle check covers new agent assignments. It leaves existing records untouched.

A direct human request is delivered as the human's own job with delivery key `task:<id>`, which is unique per worker. The task and its owed delivery are written first. The host's 5-second tick re-pushes any owed delivery after a crash, a full inbox, or a race. Delivery re-checks membership and team capacity. If either fails, the task goes to `blocked` with a note and no job is created. Images keep their in-memory attachment path and are not recovered after a restart, as before.

Regular chat retains the verbatim message and the worker replies in chat. Orchestrator decides whether the request needs work. It should answer questions from context, match corrections by subject and create a titled assignment per independent outcome. Use the task API for explicit requests. The benchmark uses its original scripted intake. Previously owed task deliveries still reconcile on upgrade.

## Initiator

Every task, event and job records its **initiator**: the verified person whose request started the chain. Billing uses it ([factory-team.md](factory-team.md)). The host sets it once, at creation, and never changes it on retry, reassignment, requeue or restart. Tool input, message bodies and HTTP JSON cannot set it.

| Record | Columns |
| --- | --- |
| `tasks` | `initiator` (JSON `{"kind":"user","id":…}`), `initiator_factory` |
| `events` | `initiator` (the turn that wrote the event) |
| agents.db `jobs` | `initiator`, `initiator_factory` |

How it is derived:
- A task or job a human creates (owner chat, member job, human API, task message) gets that human.
- Anything an agent tool call creates during a delivery (assign, `factory_task_create`, `message`, `factory_task_message`, child tasks) gets the initiator of the job being delivered.
- Report and approval wakes get the initiator of the turn that caused them. Timer, webhook and watch wakes run for the owner. A monitor stores the initiator of the turn that created it, and its wakes run for that person. Only owner-initiated work can write monitors; a write during a member's turn or with an unknown initiator is refused. A monitor from an older host has no initiator; see Upgrade below.
- Older rows without an initiator use the first human in the task's parent and requester chain, then host history (Upgrade below).

A job recorded in another Factory is not run, and its task is blocked. When the pool refuses to bill a member's turn, the task is blocked with the pool's message and the job is not re-run on another account. A message steers into a running turn only when both have the same initiator. Otherwise it waits for its own turn.

### Upgrade: rows from before the initiator existed

Tasks, events, jobs and monitors written by an older host have no initiator. The host resolves each one in this order and never uses the row's age, an all-agent chain or Factory ownership to bill the owner:

1. The stored initiator.
2. A human requester up the task's parent chain.
3. Host history, using only records the host wrote:
   - The creating agent's `tool.result` for `factory_task_create`, `factory_send` (`assign`, or a message that opened a conversation task) or `monitors` (`create`) that carries the host-generated id. Exactly one such result must exist.
   - The inputs of that turn, up to the call. A `message.user` from a verified user names that user. Timer, webhook and watch inputs name the owner. An agent input names the job whose delivery receipt (`ext.agent.delivered`) the host appended right after it. That job's stored initiator is used, or its event's, or its delivery key's task is resolved again, up to 8 levels with a cycle guard.
   - Every input of the turn must agree. Anything missing or ambiguous is unproven.

A proven initiator is stored on the row once, at host startup or at delivery.

Unproven work is kept, not failed:
- The task is blocked with `needsOwner: true` and a note whose `code` is `initiator_unattributed`.
- The job is parked: it is not run, not failed and not dropped, and its delivery key stops any re-push from duplicating it.

The owner adopts it with `PATCH /factories/:f/tasks/:id {revision, adopt: true}` (owner only; agents and members cannot). The task is then billed to the owner and requeued. The parked job runs once under its original job id and delivery key. Other parked work that now resolves, such as children of the adopted root, runs too.

A legacy monitor that cannot be proven is paused and kept, with `lastOutcome.reason` starting `initiator_unattributed`. The owner resuming it (`PATCH /agents/:name/monitors/:id {paused:false}`) adopts it.

At startup the host prints the counts of unattributed open tasks, jobs and monitors, and the owner's `GET /factories/:f/tasks` returns them as `unattributed: {tasks, jobs, monitors}`. Counts only, never content.

What history cannot prove stays unattributed:
- Work created in a native session that was later reset or archived.
- Report, approval and monitor wakes, which carry no delivery receipt.
- Steered deliveries whose receipt is not adjacent to their input.
- Plain messages without a task, unless their event carries an initiator.
- Turns whose inputs came from different people.

## Notifications and wakes

Peer chatter, progress and results are stored as activity. A wake is a typed host record, `ext.queue.wake`, with `{eventId, task, revision, reason}` (plus `kind`, `from`, the agent `job` and the `thread` when known). The host appends it to the recipient's ledger with author `system`/`loxomi` and `internal: true`. It is never a `message.user` row. Every task-linked delivery is a wake: messages, legacy assignments, `completed`, `blocked` and `cancelled` reports, and a human's Queue changes. The full text stays on the task, and the worker reads it with its own `factory_task` call (`factory_inbox` when the wake names only an event). `factory_tasks`, `factory_task`, `factory_task_update` and `factory_task_message` are exposed to every worker, fresh or resumed. `factory_inbox` stays readable as a fallback: each task-linked event shows a short notice as `text`, and the activity it refers to as `body`, only to that event's recipient.

`thread` is the delegated task that the turn works on. Each one has its own provider conversation: a worker starts a new job without the history of its other jobs, and a reopened job continues its own conversation. Child tasks the worker makes for itself belong to the job above them. A person's requests, and everything a coordinator does, stay in the worker's main conversation. The model does not see `thread`.

The model sees a wake only as a labelled reference, never as peer text: `Host Queue wake (not a person; read it with factory_task): {"queueWake":{"task":57,"revision":4,"reason":"assigned","from":"backend-lead"}}`. The label is one constant (`WAKE_LABEL` in [wake.ts](../packages/core/src/agent/wake.ts)) used on every channel below and in the continuity handoff, so the turn input says what it is and how to read it whatever instructions a thread holds. A Codex thread resumed by a newer host may keep the developer instructions it was started with, if the app server does not apply them on `thread/resume`; the label makes such a thread read the wake with `factory_task` anyway. The JSON after the label is unchanged, with the same key order. Every Factory worker prompt states once that this form is a host Queue reference, never a person speaking, and states the approval rule once: only the owner approves actions, through host-verified approval. A wake's job keeps its initiator, so billing and provenance follow the work that caused it.

### Delivery channel per provider

Factory workers use AutoEngine. Tool responses carry only tool data. A correction, message or wake has its own input channel, so a JSON response stays parseable.

| Provider | Turn start | During an active turn |
| --- | --- | --- |
| Claude Code ≥ 2.1.223 | Synthetic user input with `isSynthetic` and `client_composed` | The same input at once. Claude Code reads it after its running tool, or in one more turn if its answer was already final. Its `--replay-user-messages` echo confirms delivery. Without that echo the input falls back to a continuation |
| Older or unknown Claude Code | Plain labelled text | The same, as plain labelled text |
| Codex app server | Labelled text via `turn/start` with `turnTrigger` set to `loxomi.queue_wake` | A separate `turn/steer` with the expected active turn ID at a dynamic tool boundary. An unsupported or rejected request falls back to a continuation |
| Direct API providers | A system context block with the labelled reference | No native session to join |

The host records a wake that joined a running turn as `steer` on its internal event. Turn-start and continuation traces in `ext.queue.wake.channel` report the provider and `synthetic` or `text`. A mixed batch of wakes and human or peer messages uses text. A Claude Code correction can arrive too late to affect an action already underway. Interrupt a running worker to stop the current turn.

### Retry

A wake is retried once, under the same job id and delivery key, when the worker's `factory_task` call for that task fails or the turn fails. A normal end settles the wake whether or not the worker read it. A wake interrupted by a host stop is requeued once at startup unless the ledger already shows the read. An owner's stop is final. After the retry is spent the host adds a system note with code `wake_unread` to the task. The note changes no status, wakes no one and does not set `needsOwner`. A wake whose single retry is itself cut by a crash (attempts = 1) stays `interrupted` without a `wake_unread` note; the task keeps its activity, and the next Queue change wakes the worker again.

Each `events` row records its structured `reason` (`message`, `assigned`, `completed`, `blocked`, `cancelled`, or the wake reasons) and the `activity` it carries. Busy steering reads that marker and never the delivered text. Messages and reports may join a busy recipient's live turn, in order, behind nothing queued. Assignments (`assign`, or a wake whose reasons include `assigned`) always get their own turn. Older rows without a reason never steer.

### Human-visible history

The recipient's ledger receives each wake as `ext.queue.wake`, marked with a top-level `internal: true` (a nullable `internal` column). Only the in-process host sets it, through `HarnessServer.submit(..., { wake })` or `{ internal: true }`. Roles sets it for Queue wakes and verified peer and host jobs, except approval notices. A human's own request text and approval notices stay visible as `message.user`. No HTTP route passes either option, and nothing in an input payload can set it. Older ledgers keep their agent `message.user` rows; history renders them as provenance (`author.kind`, `internal`), never as text the owner typed.

A turn whose starting input is internal is internal as a whole. While it runs, the host marks every event appended to that stream with `internal: true`: turn start and completion, agent text, tool calls and results, thinking, drafts and errors. The marking comes from the turn's origin at append time (`Ledger.internalTurn`, set by the server), never from model or tool content. Approvals and questions (`approval.requested`, `approval.resolved`, `question.asked`, `question.answered`, `question.cancelled`) stay visible and unflagged, so the owner can still act on them. `approval.requested` carries the gated call's `tool` and `input`, so the owner never approves blind even though the `tool.call` itself stays internal. A human input joining the turn ends the scope, and everything after it is visible. A notice steered into a human-started turn hides only its own `message.user`. A handoff or compaction summary that covers internal events is internal too. Factory delivery receipts (`ext.agent.sent`, `ext.agent.delivered`) are always internal.

The server keeps internal events in the audit ledger and filters them out of live socket fan-out, socket replay, drafts and the directory `events` count. Status reports a turn with no human input as running, with `requestedBy: "queue"` and the detail "working on a Queue task", never peer text. The UI hides any event with `internal === true`, except the approval and question kinds, which it always shows.

### Keyed owner sends to an agent

Normal chat uses the durable job key and the server's steering receipts. References to a task or a Queue steer in the recovery cases below apply to previously persisted deliveries and scripted task intake.

An owner message to a Factory agent's chat may carry a `requestKey` (see DESIGN.md, Send identity). The agent inbox keeps the key, the body digest and the queue time on the owner's job row (nullable `jobs.request_key`, `jobs.digest`, `jobs.queued_at`). This covers every branch: a plain job, an image job, the steer job on the task being delivered, and the job owed for a new task. The job delivers through `submit(..., { requestKey })`, so its `message.user` carries the key. A send that steers into the running turn goes through `steerInput()`. Agent, peer, wake, notice and internal jobs never carry a key.

`agents.keyedInputs` answers only for the caller's own keyed jobs that are still queued in that agent's inbox. Parked, running, removed and finished jobs are never listed, and nothing of another person or session is.

- `find` lets a retry after a lost ack (a restart) match the durable job, so it never creates a second job or task. A retry of a job that already ran replays `accepted`. A retry of a job that will never run is 409 `request_dropped`, and a different body is 409 `request_key_conflict`.
- `remove` retires the row in one conditional update, `status='removed'` from `queued`, so either it or the inbox's take wins. The retired row's delivery key blocks any re-push, including after a restart. A task made solely for that input and still untouched (queued, revision 1, no children, requested by the caller) is cancelled with an owner note. Any other task, such as a steer's open task, only gets an owner note saying the message was withdrawn and never reached the worker. The same rule applies when the owner removes an input that was already handed over and waiting in the agent stream's queue.
- `remove` of an input held for the running turn (status `steering`) answers `"delivering"`, which the server maps to 409 `{code:"delivering"}`. The item stays listed. Once the hold is released it is queued again and removable; if the turn consumes it, its `message.user` follows as usual.

A 503 from a keyed send means nothing will run. If the Queue already recorded the request when the inbox push failed, the host compensates before answering, by `remove`'s rule: the task made solely for this send is cancelled with the owner note "Not delivered: the worker's inbox was unavailable." (the tick never delivers a cancelled task), and a steer's open task gets that note naming the activity. A same-key retry is then a fresh send. If the compensation fails too, the answer is 503 `{code:"inbox_unknown", task}` and a system note is attempted (no `needsOwner`). The task's owed delivery keeps the key (nullable `task_deliveries.request_key`, `task_deliveries.digest`), so the tick delivers it once with that key and a same-key retry delivers that task instead of creating another; a retry with a different body is 409 `request_key_conflict`. If that delivery is refused (for example the task moved to another worker), the task is blocked and the send is dropped once as `failed`.

Steer and image sends reconcile the same way (#1411). Each has its own delivery record in `send_deliveries`, written in the same transaction as its Queue write. An older host never reads that table.

- A text steer: `steer:T:A`, state `owed`, with the key and digest when keyed. An unkeyed one can't be retried, but the tick still delivers it once.
- An image send: `image:T` for its own task, or `image:T:A` for a steer on an open task. State `waiting`, with the key and digest when keyed.
  - The image job's delivery key extends the record's key: `image:T:<uuid>` or `image:T:A:<uuid>`.

The system note written after `inbox_unknown` names a same-key retry only when the send carried a key. An unkeyed text send's note says only that the next host tick delivers it once, and an unkeyed image send's note says it is not delivered. The image wait is the server's `SEND_WINDOW_MS`, imported from `@secondaxis/server`.

A record is settled `delivered` once its job exists or the input steered into the running turn. A successful compensation settles it `withdrawn` in the same transaction as the note, so a plain 503 never leaves anything owed. After `inbox_unknown`, a same-key retry with the same body reconciles the original send. It never writes a second steer activity or task.

- **Steer:** the retry pushes the job for that activity under the key, or steers it into its task's running turn. The tick does the same when no retry comes. A keyed steer still held by its running turn (steered in, but with no `message.user` and no drop yet) is never steered or pushed again. It stays owed until the ledger shows one of them. If its drop is reported, it never runs. If the host stops first, the next host delivers it once. If the task has closed (`done` or `cancelled`), the send is dropped once as `failed`, and a system note names the activity: "Not delivered: this task closed before the message at activity A reached the worker."
- **Image:** the host keeps no copy of the images, so the tick never delivers a waiting record. A retry must bring the same images. The digest covers them, so different images, or none, answer 409 `request_key_conflict`. The retry re-attaches them in memory and pushes the original task's or activity's job.
  - If no matching retry arrives within the send-dedupe window (10 minutes), the tick drops the send once as `failed`. Its own task is cancelled with the system note "Not delivered: the attachment was not received again." A steer's open task stays open and gets a note naming the activity.
- A dropped record answers every later same-key retry with 409 `request_dropped` (`failed`), across restarts, and reports nothing again.
- Only the sender's own key matches.

What the client is told (the contract on #1261):

- 503 `{code:"inbox_unknown", task?}` means the outcome is unknown and a retry with the SAME key is safe.
- That retry answers one of:
  - 202 accepted, queued or steered: reconciled.
  - 409 `request_dropped`: it will never run.
  - 503 `inbox_unknown` again: still unknown.
- The UI shows `inbox_unknown` as "Delivery uncertain" with a same-key Retry. It never shows it as safely unsent, and never mints a new key for it.

A keyed job stays owed until its input is on the ledger. At a host stop, a running keyed job stays `running`. The next host requeues it under the same id and key, unless the ledger already shows its `message.user`, in which case its turn was cut like any other. A keyed image job can't survive a restart, because its images live in memory. It is dropped once as `failed`.

Drops are reported exactly once. The inbox calls `inputDropped(..., "failed")` only for a job the host never received: one refused or failed before `submit`. From hand-over on, the server reports a turn that ended without appending the input. Shutdown drops nothing.

### Tool lists after a restart

A Codex thread registers its dynamic tools only at `thread/start`, and `thread/resume` takes none. AutoEngine saves a fingerprint of the tool list (names and input schemas, including deferred tools) with each native session. When a Codex session's fingerprint differs from the current list, or the session predates fingerprints, the next turn starts a fresh native session with the usual ledger handoff. Claude rebuilds its MCP bridge every run and keeps resuming.

These changes wake a worker:

- assignment or reassignment, for the new assignee
- a message, for the named workers, or else the assignee, or the requesting agent when the assignee writes
- `blocked`, `in_review`, `done`, `cancelled` or a result, for the requesting agent
- `done` on a child, for the parent's assignee
- `cancelled`, for the assignee
- `stuck`, for the agent that handed out jobs that are no longer moving

The host looks for stuck jobs every 30 seconds. A blocked job is stuck when none of the tasks in its `waitingFor` is moving, or, if it names none, when no other job handed out by the same agent for the same person is. A task moves while its worker works, is about to start or waits for a person, or while something it waits for moves. A worker that has sat for three minutes on a silent command or background job is not moving. So two jobs that wait for each other are found even while many others run. The report comes three minutes after the job was blocked. When nothing is blocked, it comes once every job has been quiet for ten minutes. The host writes one note on a stuck task that lists the jobs, their state and what each waits for, and wakes the agent that handed them out. If nothing changes it repeats after 6 minutes, then 12, then 24, up to hourly. After a restart, or when the computer was asleep, every job gets its full time again. The check changes no status and stops no work.

Progress notes, claims, `in_progress`, urgency and tag changes wake no one. The actor is never woken by their own change. Only one notice per recipient and task is pending at a time, and later changes rewrite it. Human changes wake agents through that human's own job, after the same membership and capacity checks. These wakes are recorded in `task_wakes`, one per worker and task, and kept until delivered. A later wake keeps the newest revision and merges the reasons. The host tick delivers it once the inbox has room, with delivery key `task:<id>:wake:<worker>:r<revision>`. The wake job carries only the id, revision and reasons. A message body stays on the task, except for an owner message on the task a worker is delivering right now, which joins that live turn as steering.

Every turn's instructions carry a snapshot `[id, revision, status, urgency, assignee, requester, needsOwner]` of the open tasks the worker is involved in, along with the task the turn is delivering. Task text never enters privileged instructions.

## Worker tools

`factory_tasks`, `factory_task` (`since` returns newer activity only), `factory_task_create`, `factory_task_update` (with optional `revision` for a compare-and-set), `factory_task_message`. Mutations accept a `request` key. A replay returns the same result, and the same key with a different body is refused. `factory_send` gains an optional `task` to attach a message to a task.

### Workload counts

The roster and `list_agents` sort available workers by increasing queued plus in-progress work. Unknown loads follow known loads. A worker is `availableNow` when unpaused, idle, waiting on no approval and its runtime inbox is known to be empty. It can still have open tasks. Check the worker's role, dependencies and file ownership before dispatch. This ordering is a point-in-time hint. It makes no reservations.

`list_agents` answers "how many tasks are queued for worker X?" from the task records, through `TaskQueue.workload(assignee)`. Each worker carries `tasks`:

```json
{ "available": true, "source": "factory-queue", "scope": "complete", "assignee": "backend-lead",
  "counts": { "queued": 3, "inProgress": 1, "blocked": 0, "inReview": 0, "paused": 0, "open": 4 },
  "ids": { "queued": [3, 5, 7], "inProgress": [1], "blocked": [], "inReview": [], "paused": [] },
  "idsComplete": true, "parentsWithOpenSubtasks": 0, "excluded": { "conversations": 2 }, "executingTask": 1 }
```

- **Scope:** counts cover this Factory's open tasks assigned to that worker, from any issuer.
- **One count per task:** each task ID counts once, under its Queue status. Parents and subtasks count flat; `parentsWithOpenSubtasks` shows the grouping.
- **Excluded:** done and cancelled tasks, conversation threads, messages, notices, retries and wakes.
- **Statuses:** `inProgress` means accepted or in progress, not executing right now. `executingTask` is the task whose turn is running, or null. A delivered task the worker has not claimed stays `queued`.
- **IDs:** listed up to 500 per status. `idsComplete: false` says the list was cut, while the count stays exact. `factory_tasks` is capped by its `limit`.
- **When counts are withheld:** agents see the whole Queue by contract, so `scope` is `complete`. A member-authored turn, or a workspace without a Factory, gets `{ "available": false, "reason": … }` and never an inferred total.

The old ambiguous counters are runtime delivery jobs, not tasks:
- `runtimeJobs: { queued, interrupted, failed }` labels them.
- The agent-facing `list_agents` output no longer has the top-level `queued`, `interrupted` or `failed`.
- The owner HTTP `GET /agents` keeps those three fields for existing clients, alongside `runtimeJobs` and `tasks`.

A plain `factory_send` message (no `task`, no `direct: true`) is attributed by the host:

1. If the sender's current turn is delivering open task T and the recipient is T's requester, assignee or a participant, the message goes on T (`attributed: "current"`).
2. If the sender has no open current task, and exactly one open task involves both peers, the message goes on that task (`attributed: "shared"`).
3. Otherwise, including when the recipient isn't involved in the sender's current task or two shared tasks are open, the host creates a separate conversation task: requester = sender, assignee = recipient, source `agent`, private, tag `conversation`, with the message as its request (`attributed: "conversation"`). It never attaches to an unrelated task.

Every peer message is stored as task activity, and the recipient gets only the notice. Attribution never adds a participant. A replay with the same `request` returns the same task, revision and attribution, without a second task, activity or notice. `direct: true` skips attribution and always opens a conversation task. Conversation tasks never close automatically. They stay in the Queue under the `conversation` tag and are left out of `openTasks`, the turn snapshot and the task board, unless one needs the owner. Either participant closes one with `factory_task_update`. `private` limits human members only. The Queue stays open to every worker. An explicit `task` wins. `factory_update` (accept, block, complete, cancel) writes its text as activity on that same task.

## HTTP

Mounted under the existing header-bearer `/factories` route. The bearer's role comes from `queueRole`: the owner, or an active member (`admin` or `user`). Anyone else, and any other Factory id, gets `404 {code:"factory_not_found"}`.

### Member scope

Every decision is computed on the host from the bearer. The owner sees and controls everything, and every task carries `caps` with all flags true. A member sees a task when any of these holds:

- they are its requester or author
- they are a watcher, which only their own create or comment makes them
- `visibility` is `"team"`, which only the owner or an admin can set
- they are an admin and the requester is a non-owner human

Nothing else is visible: no owner, agent, chat or legacy tasks unless shared. Lists are filtered before the limit. A hidden task answers exactly like a missing one (`404 task_not_found`). `parent`, `children` and `related` drop ids the member cannot see. Owner steering entries are never shown to a member. Owner chat to a worker that is delivering a member's task becomes its own task instead of steering.

| Capability | Who |
| --- | --- |
| `canComment` | Anyone who can see the task, while it is not `done` or `cancelled` |
| `canCancel`, `canRetry` (`cancelled`/`blocked` → `queued`), `canEdit` (urgency and tags) | The requester, or an admin when the requester is a member |
| `canShare` (`visibility`) | Owner or admin |
| `canReassign`, `canResolve` (every other status, `result`, `note`, `needsOwner`) | Owner only |

A missing flag means false. A call without the capability gets `403 forbidden`. Member create allows exactly `request, title, assignee, urgency, tags, requestKey`, and `assignee` must be a Factory agent. It goes through the member-job path: `source:"member"`, a full inbox gives 503 and writes nothing, and membership and capacity are checked again at delivery. Create, comment and retry by a member need team capacity, otherwise `409 capacity_not_team` with nothing written. Cancel does not. A member's comment or retry that wakes an agent is a job authored by that member. `viewer` is `{role, canCreate, canEdit, reason?}`. Members get `workers` without `queuedJobs`.

Message activity with a single addressee also carries `recipient: {kind:"agent", id}` next to `to`. Anyone else, and any other Factory id, gets `404 {code:"factory_not_found"}`. Errors are `{error, code}` and every response is sent with `cache-control: no-store`.

```
GET   /factories/:f/tasks?scope=open|all&assignee=<id|none>&status=&tag=
      → {version:1, viewer:{canCreate,canEdit}, workers:[{id,name,running,paused,queuedJobs}], tasks:[Summary]}
GET   /factories/:f/tasks?scope=closed&limit=1..100&before=<cursor>&assignee=&status=done|cancelled&tag=
      → {tasks:[Summary], next: <cursor>|null}
GET   /factories/:f/tasks/:id → {version:1, task, request, activity, result}
POST  /factories/:f/tasks {request, title?, assignee?, urgency?, tags?, parent?, related?, requestKey}
      → 201 {task}; replay 200; changed body 409 conflict
PATCH /factories/:f/tasks/:id {revision, status?, assignee?, urgency?, tags?, needsOwner?, result?, note?, visibility?, title?, parent?, related?}
      → 200 {task}; stale 409 {code:"conflict", task}
POST  /factories/:f/tasks/:id/messages {text, requestKey, kind?: "message"|"note"|"steer"} → 201 {activity, task}
```

A retitle (`title`, or `factory_task_update {title}`) is allowed for the owner, a member on a task they requested, and agents that are the task's requester, its assignee or a coordinator (no manager). It records `retitled {from, to}` for the caller, bumps the revision and wakes no one. `parent` (a task id or `null`) and `related` are owner-only over HTTP; members get `403 forbidden`. A member's view drops linked ids it cannot see, in the summary and in `linked` activity.

`scope=closed` is the closed history: done and cancelled tasks, newest first (`updated DESC, id DESC`), 50 per page by default and at most 100. The cursor is opaque to clients (base64url of the last row's updated time and id). `next` is null on the last page, and a bad cursor or limit is `400 invalid`. Paging is keyset-based, so an update to a row already seen never shifts or repeats the next page; a row updated after it was paged past moves to the top of the history. Member visibility is part of the query, so a member's page is never short because of hidden rows. `scope=open` and `scope=all` are unchanged. The worker tool `factory_tasks` takes `status: "closed"` (with `limit` and `before`) and returns the same `{tasks, next}`.

`Summary` also carries `caps`, plus `active: true` while the assignee's current turn is delivering that task. Codes: `invalid` (400), `forbidden` (403), `factory_not_found`/`task_not_found` (404), `conflict`/`capacity_not_team` (409), `provider_unavailable` (503), `internal` (500). Fixture: [task-queue.json](../packages/core/test/fixtures/task-queue.json). Board feed fixtures (a root with two children plus an unrelated task, 60 closed plus 3 open with the first closed page, a legacy 2,000-character request, a retitled explicit title, a blocker, a member view): [task-queue-feed.json](../packages/core/test/fixtures/task-queue-feed.json), produced by `taskQueue.feedFixtures.test.ts` through the real routes (regenerate with `UPDATE_FIXTURES=1`).

## Undo

Upgrading is in place and keeps every row. Downgrading is not automatic. An older host inserts legacy assignments with a positional five-value `INSERT INTO tasks VALUES(...)`, which fails once the new columns exist. To run an older host on the same `factory.db`, stop the host, back up the file, and rebuild the legacy table:

```sql
BEGIN;
CREATE TABLE tasks_legacy(id INTEGER PRIMARY KEY, issuer TEXT NOT NULL, worker TEXT NOT NULL, state TEXT NOT NULL, brief TEXT NOT NULL);
INSERT INTO tasks_legacy SELECT id, issuer, worker, state, brief FROM tasks;
DROP TABLE tasks;
ALTER TABLE tasks_legacy RENAME TO tasks;
DROP TABLE IF EXISTS task_activity; DROP TABLE IF EXISTS task_links;
DROP TABLE IF EXISTS task_requests; DROP TABLE IF EXISTS task_deliveries; DROP TABLE IF EXISTS task_wakes;
COMMIT;
```

Queue-only history, results, tags and links are lost in a downgrade. Legacy rows, events, cursors and sessions are unaffected. The added `events.attributed`, `events.activity`, `events.reason`, `events.initiator`, `tasks.initiator`, `tasks.initiator_factory`, agents.db `jobs.initiator` and `jobs.initiator_factory`, monitors.db `monitors.initiator`, agents.db `jobs.attempts`, `jobs.request_key`, `jobs.digest` and `jobs.queued_at`, factory.db `task_deliveries.request_key` and `task_deliveries.digest`, and ledger `events.internal` columns are nullable and ignored by older hosts. An older host's projection skips `ext.queue.wake` events, and it delivers a still-queued wake job as its reference text. An older host ignores the keyed columns, never takes a `removed` job, and delivers a queued keyed job or an owed keyed delivery without its key. An older host does not attribute work to an initiator. An older server would show internal inputs again.

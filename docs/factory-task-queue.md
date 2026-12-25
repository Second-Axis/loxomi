# Shared Factory task queue

Each Factory has one shared task queue. It lives in the Factory's existing `factory.db` and extends the legacy `tasks`, `events` and `cursors` records in place ([queue.ts](../packages/core/src/factory/queue.ts), [runtime.ts](../packages/core/src/factory/runtime.ts)). Every worker, including the Orchestrator, has the same queue rights, and everyone in the project reads all of it. Routing preferences come from prompts only.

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
| `needsOwner` | Set explicitly, by the owner or by an agent that reports to no one (the coordinator). Any other agent is refused and marks the task blocked with its question for the coordinator. Nobody can set it with `--benchmark`. It stays set through status changes. Cleared by the coordinator with `needsOwner: false`, by the owner's own status change or "Clear owner flag", and by done or cancelled. Another agent cannot clear it except by closing the task. With the tool it needs `ownerText`, which is what the owner reads. An open [ask](#asks-to-a-person) to the owner also sets it and keeps it set, whoever changes the status, until the ask closes. A question to a teammate doesn't set it |
| `ownerAsk` | When present: the open [ask](#asks-to-a-person), in the view of the person it is put to. The list of a ticket's asks (`ownerAsks`) shows the owner a teammate's too, with `askedOf`, their name |
| `ownerReply` | Owner's view only, when present: the owner's last reply on the task as `{at, received, receivedAt?}` |
| `message` | What the ticket and its card say to the person who reads them ([below](#what-the-owner-reads)). The host builds it on every read |
| `blocker` | While `blocked` or `paused`: the first sentence (at most 200 characters) of the note or result that came with that status change, else `null`. Set on the change (Queue update, unattributed hold, legacy `factory_update`), cleared by any other status. Stored in nullable `blocker`; on upgrade each blocked or paused row is backfilled once from its latest note or result |
| `waitingFor` | While `blocked` or `paused`: the ids of the tasks it waits for, when `factory_task_update` named them (up to 20, same Factory). Absent otherwise. Cleared by any status change. Stored in nullable `waiting_for` |
| `waiting` | Why the task has not started, as one sentence from the host, for example "Waiting for room on this Mac: memory 93% used." Computed on each read, never stored. Absent otherwise. A teammate gets it without the machine's figures |
| `urgency` | `urgent`, `high`, `normal` (default), `low`. Sorting only, never a gate |
| `tags` | Up to 20 lowercase tags. The host alone sets `self-started` ([below](#self-started-work)). It tags the task of a passed proposal `proposal` ([factory.md](factory.md#proposals)) |
| `parent`, `children`, `related` | Linked split and related tasks. Set at creation, or later by the owner (`PATCH {parent, related}`) or a coordinator agent (`factory_task_update`, `parent: 0` clears). Same Factory only, no self-links, no cycle in the parent chain, a task is either the parent or related, and `related` (the full set) holds at most 20. A change records `linked {parent?, related?}` and wakes no one. A coordinator creating work that serves an owner request passes `parent` (stated in `factory_task_create`) |
| `source` | `chat`, `member`, `api` or `agent` |
| `visibility` | Who may write on the task besides the people it belongs to: nobody (`private`, the default) or everyone in the project (`team`). Everyone reads it either way |
| `request` | Verbatim text and author, preserved exactly |
| `activity` | Ordered history: `created`, `status`, `assigned`, `urgency`, `tags`, `note`, `message`, `steer`, `result`, `delegated`, `needs_owner`, `retitled` (`from`, `to`), `linked` (`parent`, `related`), `owner_ask` (`ask`, `state`, and `asked` when it was put to a teammate: `you` or their name) |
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

### Self-started work

An agent may start work by itself ([monitors.md](monitors.md#own-wake-ups-and-own-work)). The host tags such a task `self-started`, and the page shows "Started by an agent" on its card, in the history and in the task. A new task gets the tag when:
- it comes from the agent's own turn: one that its own wake-up, a self-started task or a mention on the message board started; or
- the agent gives it to itself during work it was given; or
- its parent has the tag.

What the agent creates after LM asked [what its result leaves open](#what-a-result-leaves-open) gets the tag too, also in a turn that a person's message started. What LM does with such a task is in [factory.md](factory.md#an-agents-own-task).

It does not get the tag when a person's message started the turn, or when it is a part of open work that the agent has or ordered. Nobody can set or remove the tag, and a value in `tags` is ignored. The initiator is unchanged: it says whose accounts pay. The tag says that nobody ordered the work, so it never counts as the owner's order for the AWS profile.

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

## What the owner reads

A ticket opens with a message for the person who reads it. The order, the notes and the result are written for agents, so they are closed below it. The host builds the message from the task's records on every read ([ownerMessage.ts](../packages/core/src/factory/ownerMessage.ts)), and the page, the hosted page and the iPhone app show it as it is.

| `message` | Meaning |
| --- | --- |
| `state`, `label` | One of `working` (Working), `waiting` (Waiting for other work, Waiting for the owner, or Waiting for and a teammate's name), `you` (Waiting for you: only when the reader has to act), `done` (Done), `cancelled` (Cancelled). The exact `status` is under "Details" |
| `headline` | Whether the owner has to do something: "You don't need to do anything", "Backend Lead needs your approval", "This stopped and needs you" |
| `text`, `line`, `by`, `at` | What is going on, its first sentence for the card, who wrote it (`null`: the host) and when |
| `about` | What the task is and what the owner gets from it, from `ownerText` at creation |
| `progress` | For a task that was split: "1 of 3 parts done" |
| `act` | `retry` or `adopt`: the button beside the message |
| `connect`, `times` | The job [waits for an account](#work-that-waits-for-an-account) of the reader: `first` or `another`, for a button that leads to Settings › Accounts. `times` are the times in `text` and `line`, as `{text, at}`, for a page in another time zone |
| `replyTo` | The agent that gets a reply. The reply button names it |
| `reply` | The owner's last reply: `text`, `at`, `to`, and `state` `sent`, `read` or `answered`. `answer` holds the agent's words when it answered with a message instead of a new `ownerText` |

**Who writes it.** Agents, with `ownerText` on `factory_task_create`, `factory_dispatch`, `factory_send` (assign), `factory_task_update` and `factory_update`. It is at most three sentences and 400 characters. Code, commit ids and hidden characters are refused. The rule is in every agent's instructions (`OWNER_TEXT_RULE`), which the host adds, so existing projects have it after an update. With `--benchmark` nobody reads it, and the tools don't have it. The columns are `about` and `owner_text`, both nullable.

**How long it holds.** `owner_text` is shown only while nothing about the task's state has changed since it was written: status, assignee, `needsOwner`, an ask, or what it waits for. After that, and for tasks from before it existed, the host says what the records show: who works on it, what it waits for by title, why it has not started (`waiting`), or that it stopped. An older note is never shown as the present reason. While an agent's flag stands, that agent's own later text counts.

**What waits for the owner.** An open ask, a flag, a task held for adoption, and a task the owner ordered that stopped when no agent decides how it goes on. The Queue puts these first, under "Needs you", with the whole text. The group is always there and says "Nothing needs you" when it is empty.

**What waits for a teammate.** A question about their own job, a [call to their own MCP server](#a-jobs-tool-call-that-waits-for-approval), and a job they ordered that stopped when no agent decides how it goes on. It is under "Needs you" for that teammate only, and everyone else reads "Waiting for Kabir Singh". What waits for the owner reads "Waiting for the owner" for a teammate, who gets no words written for the owner, no `replyTo` and no `reply`.

**The owner's reply.** It goes to the agent that asked, else the assignee, else the coordinator, also on a finished task. If that agent is retired it goes to the coordinator above it. It wakes the agent with reason `owner_reply`. If the turn fails twice or the agent is removed before it read the reply, the coordinator gets it. A reply that a crash cut off is sent again when the host starts. It approves nothing.

## Asks to a person

An ask is what a job puts to a person: the owner, or the teammate whose job it is. A **step** is something only the owner can allow: the owner's own sign-in, payment or permission, or something that cannot be undone or reaches beyond the project. The host alone supplies its two buttons, `Approve` and `Deny`, and what they mean. A **question** is a choice only that person can make. It has the agent's own answers, and none of them approves anything. Agents decide everything else.

**What counts as a yes.** For such a step, only the owner's own words that name it, written when they knew its effect, or `Approve` on an ask that says the effect. A wish for the result, a deadline, a yes to something else and silence do not count. A coordinator orders the work up to the step and says that the worker asks before it, or quotes the owner's yes. These are rules in every agent's instructions (`ASK_RULE` in [roles.ts](../packages/cli/src/roles.ts)). The host can't tell whether an agent files the ask at all.

**Who gets it.** A question goes to the person who started the job. The host decides that from the job's [initiator](#initiator), not the agent. `forOwner: true` sends it to the owner instead: for approvals, main, releases, settings, accounts and money, also when it concerns both. A step always goes to the owner. So does a question in a job whose starter is unknown or has left. When a member leaves, their open questions become the owner's. `owner_asks.asked_of` holds the member's id, and is null for the owner.

That person sees it once and answers once, in any of the places below, and the job goes on with an answer the host has verified. The record is `owner_asks` in factory.db, so it survives a host restart. Types and rules: [asks.ts](../packages/core/src/factory/asks.ts).

| Step | What happens |
| --- | --- |
| File | The task's worker, or the coordinator for it, calls `factory_ask_owner {task, action, changes, canUndo, stoppedCall?, request}` for a step, or `{task, question, answers, forOwner?, stoppedCall?, request}` for a question. The answer to the call says who was asked (`askedOf`). `action` is the exact step in plain words. `answers` holds two to four labels, and none of them can be Approve or Deny. A task has one open ask at a time. The text never changes: a changed step needs a new ask. Text with direction marks, zero-width or other invisible characters, or control characters other than a line break and a tab is refused, and the error names the character ([visible.ts](../packages/core/src/policy/visible.ts)) |
| Stopped by Claude Code | Claude Code's auto mode has a safety check of its own. It stops a call without asking LM, and an answer that LM delivers doesn't lift it, because it isn't the owner's own message to Claude Code. The host keeps each such call with its task (`stopped_calls`, [stoppedCalls.ts](../packages/core/src/factory/stoppedCalls.ts)) until the same call runs. An ask on that task is refused once with the list of these calls, and the agent sends it again with `stoppedCall`: the number of the call it is about, or 0. If it is about one, the card carries a note from the host before anyone answers: which call was stopped, that the answer doesn't lift the check, and what does. The worker reads the same with the answer. Once the owner has answered, another ask about the same call is refused |
| Notify | The host sets `needsOwner` if it is for the owner, wakes the Orchestrator of the person who is asked (reason `owner_ask`) and shows the ask in that chat and in the worker's, to that person only. The worker ends its turn or does other work. It does not wait |
| Withdraw | The worker, whoever filed it, or the coordinator calls `factory_withdraw_ask {task, ask, reason, answer?}`. This is how the coordinator answers a question that did not need the owner. It cannot approve one. A step with `canUndo` false, or saved without it, also needs `why`: `step_changed`, `step_not_needed`, or `owner_said_yes` with the owner's own sentence in `ownerWords`. Anything else is refused, and the ask stays open. The host then writes a note of its own (`withdrawnNote`): the owner has approved nothing on this ask and the step stays undone. The worker reads it on a line of its wake, and it stands in the task's history (`note`), next to the owner's words if any were quoted. The host does not check whether those words are the owner's or mean this step |
| Answer | Only the person it was put to. Anyone else, the owner included, gets `403 forbidden`. A teammate also needs team capacity, because the job goes on on their account. The first answer counts and closes the ask everywhere. A second, different one is `409 ask_closed`. The answer to a question is recorded as `chose: <label>`, never as an approval |
| Deliver | The host queues one job for the worker that has the task now, for whoever started it: a teammate's task goes on with their account and tools. The answer in it is always that person's, read from the ask. Its delivery key is `task:<id>:ask:<ask>`, with `:<n>` from the second try on |

**When it arrives.** The answer is the worker's next input, before board news, mentions, notices, other wakes and new jobs, however long those have waited. The same holds for the answer to a [tool call that waits for approval](#a-jobs-tool-call-that-waits-for-approval).

- **Its worker is idle.** The turn starts at once, also when the computer is full or Maximum agents is reached, as for a person's own chat message.
- **Its worker's running turn is on the same task.** The answer joins that turn at the next point where the engine takes input.
- **The running turn is on another task.** The answer comes right after that turn. It doesn't join, because that turn lacks what led to the question, and the approvals of the step would go on the wrong card.
- **A restart cut off the worker's turn.** That work goes on first, as the turn it still is. An answer to the same task joins it, and any other comes right after it.

The host follows each answer until the turn that has it ends (`delivered` in `owner_asks`: owed, queued, taken, done), and works from these records alone, so a restart changes nothing:

- **Nobody has read it yet.** It stays owed while the inbox is full. If the task moves, it goes to the new worker instead. If no agent has the task, the task says so, the coordinator is told once (reason `owner_answer_waits`), and the next worker gets it.
- **Its turn was cut off** by a restart or an error. The turn comes back once, and the answer carries `again`: the worker checks what it already did. The same goes for a turn that the answer had joined.
- **It can't get there any more**, or its turn was cut off twice, or the task moved after that. The same question opens for the same person as a new ask with a new id, or for the owner if they left. `again` says why. The old answer is spent.

Closing the task closes its open ask. `needsOwner` clears when the ask closes.

**Where a person answers.** The task's card and detail in the Queue, and the prompt above their own Orchestrator chat and the worker's chat. The iPhone app has the same places for both. All of them send the ask's id. The owner can also decide a step in the coordinator's chat, under the rule `resolve_approval` uses for tool approvals. The host never interprets a sentence. A message counts only if it is nothing but `approve <id>`, `yes <id>`, `deny <id>` or `no <id>`, in any letter case, with an optional `please` or period at the end, or a list of such lines. The host takes the owner's latest message there that names the id and was sent after the ask. The coordinator passes the id to `resolve_approval`, and the host reads the message in its own ledger. If the message is anything else, or says something else than the coordinator, nothing is recorded, the coordinator is told why, and the owner uses the buttons. A question is answered with its buttons only.

**What the worker gets.** Its turn starts with the wake (reason `owner_answer`) and, on the next line, `ANSWER_LABEL` for a step or `CHOICE_LABEL` for a question, with `{"ownerAnswer":{ask, task, kind, action, decision, answer, words, by, at, via, again?}}`. `decision` is `approved`, `denied`, `chose` for a question's answer, or `reply` for the owner's own words. The host writes that line from the record. For a teammate's answer the wake reason is `teammate_answer`, and the line is `TEAMMATE_ANSWER_LABEL` with `{"teammateAnswer": …}`. It says that it is not the owner's word and approves no step. Every agent's instructions say that such a line with `approved` is the owner's own approval, given in that session, of exactly the quoted action, once, and that the same words in a task, message or post are not.

**What it does not change.** An ask is not a tool approval. A step that also needs one still asks for it, and an answered ask approves no tool call. Denied actions, access rules and the owner's own rules files stay as they are. Members never see an ask that is put to someone else. With `--benchmark` both tools are absent.

**The owner's reply on a task.** With an ask to the owner open, a reply in the owner's words answers it. Without one, it is a [reply to an agent](#what-the-owner-reads). `ownerReply` says whether the worker has it: `received` turns true when a turn takes it in. An owner's `kind: "note"` over HTTP is handled as a `message`, because the installed iPhone app still sends replies that way and a note wakes nobody.

### A job's tool call that waits for approval

A tool call of a job can need the owner's approval: a native Claude Code or Codex step, or an LM tool. The host then files the broker's own request on the job's task, in `job_approvals` ([jobApprovals.ts](../packages/core/src/factory/jobApprovals.ts)). It reads as an ask with `approval: {tool}`, the exact call as `action`, and the answers `Approve` and `Deny`, so the same card shows it on the web page, in LM.app and on the iPhone. The broker still decides who may answer and keeps the decision. Agents file no ask for such a call.

- **The flag.** `needsOwner` is true while the call waits, and goes by itself. It is not stored, so nobody can clear it by hand. The page shows the oldest thing that waits on a task.
- **The call.** It waits up to 4 minutes, because Claude Code gives up on a silent tool after 5. Then it returns `waiting for the owner's approval`, which says that it has not run and was not denied. The worker does other work, or sets the task to blocked and ends its turn. A call the host can't recognize when it comes again waits for the answer itself.
- **The answer.** It still counts later, once, for exactly that call. The host compares a hash of the tool, its input and the folder it runs in. It wakes the worker (reason `owner_answer`, the line `APPROVAL_ANSWER_LABEL`), or joins the turn that is still running. After a yes, the worker makes the same call again and it runs. A changed call asks anew, and so does the same command in another folder, through a link that leads elsewhere by then, or in a folder that was replaced. If the turn with the answer is cut off, the answer comes back once with `again`.
- **The folder.** The card names the folder in which the command will run. Codex says it in each request. Claude Code doesn't, so LM asks for it with a `PreToolUse` hook on the line they already talk on (`TELL_FOLDER` in [claude.ts](../packages/cli/src/claude.ts)). That hook only listens. If the folder isn't named, the card says `cwd: not known`, the call waits for its own answer, no later call can use it, and LM allows nothing by itself. If the folder is replaced while the call waits, a yes doesn't run it, and the agent is told why. LM can't see whether a script in that folder has changed since the card.
- **The coordinator.** It is woken once when a call has waited 2 minutes (reason `approval_waiting`), with the task, the worker and the call. It can't answer. In work that a member started, that is the member's own Orchestrator, and it isn't told what the call would do ([why](factory-team.md#an-orchestrator-chat-for-each-person)).
- **A turn without a task.** An agent's own wake-up, a mention on the board or a direct message can also lead to such a call. If the turn has taken up a job of the agent by then, the request goes on that job. Otherwise the host makes a task for it once the call has waited 2 minutes, or when the call returns: "Backend Lead asks for an approval". An answer before that makes no task. All requests of one agent in work started by the same person share that task. It has the tags `approval`, `conversation` and `self-started`, so it shows only while it needs the owner, is nobody's order and doesn't count as open work. The action is only in the request, because teammates can read a task's title, notes and result. The host closes the task when no answer is open or left to use.
- **The end.** The request closes when the owner stops the turn, the task closes or goes to another worker, or the host no longer knows the call. If the owner didn't end it, the agent is told that nobody answered, not that the owner said no. A yes belongs to one worker's exact call, so it never moves with the task. If the task moves first, the task says that the call has not run.

**A call to a teammate's own MCP server.** It is that teammate's to approve ([factory-team.md](factory-team.md#a-members-own-mcp-servers)), and the job says so in the same way. `job_approvals.asked_of` holds their id, and is null for the owner.

- **They** have the task under "Needs you", with the call, `Approve` and `Deny`, as `ownerAsk`. The same request waits in the worker's chat, and the first answer counts in both.
- **Everyone else**, the owner included, reads "Waiting for Kabir Singh". They get neither the call nor its input, and 403 if they answer. The task's history says that a call waited and for which tool. For agents, `needsPerson` says who.
- **No time limit of LM's own.** The request ends with its call, and nothing of it is kept for later: when the turn stops, the task closes or moves, or the host restarts. Claude Code gives up on the silent call after about 10 minutes. The card goes, nothing runs, and the worker reads `denied: interrupted` and goes on. Codex keeps waiting, and so does the job (measured for 12 minutes). If the worker makes the call again, that is a new request.
- **They leave the project.** The request closes. It never becomes the owner's.
- **Not covered.** A turn without a task makes no card for it, and the coordinator isn't woken about it.

## Notifications and wakes

Peer chatter, progress and results are stored as activity. A wake is a typed host record, `ext.queue.wake`, with `{eventId, task, revision, reason}` (plus `kind`, `from`, the agent `job` and the `thread` when known). The host appends it to the recipient's ledger with author `system`/`loxomi` and `internal: true`. It is never a `message.user` row. Every task-linked delivery is a wake: messages, legacy assignments, `completed`, `blocked` and `cancelled` reports, and a human's Queue changes. The full text stays on the task, and the worker reads it with its own `factory_task` call (`factory_inbox` when the wake names only an event). `factory_tasks`, `factory_task`, `factory_task_update` and `factory_task_message` are exposed to every worker, fresh or resumed. `factory_inbox` stays readable as a fallback: each task-linked event shows a short notice as `text`, and the activity it refers to as `body`, only to that event's recipient.

`thread` is the delegated task that the turn works on. Each one has its own provider conversation: a worker starts a new job without the history of its other jobs, and a reopened job continues its own conversation. Child tasks the worker makes for itself belong to the job above them. A person's requests, and everything a coordinator does, stay in the worker's main conversation. The model does not see `thread`.

The model sees a wake only as a labelled reference, never as peer text: `Host Queue wake (not a person; read it with factory_task): {"queueWake":{"task":57,"revision":4,"reason":"assigned","from":"backend-lead"}}`. The label is one constant (`WAKE_LABEL` in [wake.ts](../packages/core/src/agent/wake.ts)) used on every channel below and in the continuity handoff, so the turn input says what it is and how to read it whatever instructions a thread holds. The JSON after the label is unchanged, with the same key order. Every Factory worker prompt states once that this form is a host Queue reference, never a person speaking, and states the approval rule once: only the owner approves actions, through host-verified approval. A wake's job keeps its initiator, so billing and provenance follow the work that caused it.

A mention on the [message board](factory.md#message-board) is also a wake. It names a post instead of a task and has its own label: `Host wake, an agent named you on the message board (not a person; read it with factory_board): {"queueWake":{"post":12,"reason":"mention","from":"backend-lead"}}`. It creates no task, and the agent reads the post with `factory_board`.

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

A wake is retried once, under the same job id and delivery key, when the worker's `factory_task` call for that task fails or the turn fails. A turn whose CLI ended before it was complete is no such failure: its job [goes on](#after-a-restart) and keeps this retry. So is a wake whose turn ended normally without any attempt to open the task. An owner's stop is final. After the retry is spent the host adds a system note with code `wake_unread` to the task. The note changes no status, wakes no one and does not set `needsOwner`.

A turn that made no attempt settles its wake without a retry in these cases:

- The agent had read that revision of the task before. The host records the newest revision each agent has read with `factory_task` in the table `task_reads`.
- The wake carries the owner's answer. The turn may have done the approved step, and a step runs once.
- The wake carries its news itself (a tool call that waits for the owner's approval), or the turn goes on with work that was cut off.

The input of every wake turn ends with one sentence that says that `factory_task` works in this turn (`factory_board` for a mention, `factory_inbox` for a legacy event without a task), whatever an earlier message said about missing tools. Claude Code lists the tools that a wake turn lacks compared with the owner's turn before it, and an agent once took the Queue for gone. The sentence is not part of the history that a later turn gets.

### After a restart

A turn that a stop, an update, a crash or a kill of the host cut off goes on by itself when the next host starts. This holds for every kind of job: an assignment, a task message, a person's message and a scheduled check. The host does it once per restart, before it takes other work.

- The job keeps its row, id, delivery key, initiator and conversation. Its row has status `cut`, which an older host ignores, so after a way back nothing runs twice.
- The turn starts with an `ext.queue.wake` with reason `restart`. The host's note tells the agent that it was cut off, that it must check what is done first, which of its tasks are in progress, and, for work that is not on the Queue, the original words. A message that a person added during the turn is in the note too.
- The turn resumes the native session. The host records that session in `ext.engine.session` as soon as the CLI names it, so it also works after a kill. Without a usable session the agent gets the usual handoff.
- A job whose turn had ended is over. So is one whose task got an outcome (`done`, `blocked`, `paused` or `cancelled`) after the turn began. If another task that joined the turn is still open, the agent goes on with that one.
- A job that its agent never received starts normally, without the note.
- A turn that a person stopped does not go on.
- Tasks that nobody was working on are not touched.

If the job can't go on, its open tasks are blocked with a note that begins "LM stopped or restarted and cut off this job", and the requester is woken. That happens when the turn fails again after its one retry, and when the host went down more than three times in a row within 10 minutes of the turn's start.

The same holds when only the CLI ended before its turn was complete and the host kept running: it exited, something killed it, or LM stopped it after 3 minutes without output, not counting time that the machine was asleep. The turn records `ext.engine.cut`, and its error and the host's log name who ended the CLI, the exit code or signal, and its last error lines. The job goes on when there is room on the machine, three times at most. After that its open tasks are blocked with a note that begins "The agent's program ended in the middle of this job". Cut off twice in a row, it gets the handoff instead of the native session. A wake that joined the turn and was not read is delivered again. An owner's answer keeps its own rule (see above), and a dream is not repeated.

A killed host leaves its CLIs running, and they would go on with the work. The next host ends them, with everything they started, before any job goes on (`endLeftovers` in `packages/cli/src/protocol.ts`). It never goes by a name or a command line:

- Each host records a CLI in this project's `agents.db` before the CLI gets its first input: process ID, start time as the system reports it, the host's own process ID and the agent. A CLI that can't be recorded is not used.
- The next host ends a process only if the ID and the start time are both as recorded and the host that started it is gone. If another program has the number now, the record is dropped. A process without a record, such as the CLI of another host or one that a person started, is never looked at.
- What a command of the CLI started in a session of its own, such as another LM host, is left alone.
- If the start time was not recorded or can't be read, or the host that started the CLI is still running, the process is left alone. The host's log says so, and so does the task, or the chat if a person asked. That agent takes no turn until the process has ended. Then its job goes on by itself.

**Messages that a busy agent had not read** are delivered by the next host, once each and in order, with their author, key, images and files. This is the same after a stop and after a kill, and for the page, LM.app, the iPhone app and `lm attach`.

- A message that joins a running turn is in the agent's inbox first (status `steering`). It is done only when the CLI has confirmed that it read it. If only the turn ends before that, its author is told, as before.
- The owner's messages join the turn that goes on. A message with images or files, and a teammate's message, gets a turn of its own, and the ones after it wait behind it.
- The images of a waiting message are kept in `job_images` in the project's `agents.db`, and are deleted as soon as it is delivered, withdrawn or dropped.
- Before anything is delivered, the host checks each waiting message (`settleGiven` in `roles.ts`). One that is in the chat already was read. So was one that Claude Code noted in its own transcript, which happens when the CLI of a killed host went on for a while: `jobs.offer` says where to look. Such a message takes its place in the chat and is not delivered again. Codex ends together with its host, so it needs no such note.
- A withdrawn message is not sent. While it waits after the restart, its author can still withdraw it.
- A reply on a task is owed from the moment it is written, so if the worker had not read it, it wakes the worker again.
- A plain chat without an agent has no inbox. Its waiting messages are in memory only.

Each `events` row records its structured `reason` (`message`, `assigned`, `completed`, `blocked`, `cancelled`, or the wake reasons) and the `activity` it carries. Busy steering reads that marker and never the delivered text. Messages and reports may join a busy recipient's live turn, in order, behind nothing queued. What starts work (`assign`, or a wake whose reasons include `assigned`, `own`, `wait_over` or `wait_cancelled`) always gets its own turn. Older rows without a reason never steer.

### Human-visible history

The recipient's ledger receives each wake as `ext.queue.wake`, marked with a top-level `internal: true` (a nullable `internal` column). Only the in-process host sets it, through `HarnessServer.submit(..., { wake })` or `{ internal: true }`. Roles sets it for Queue wakes and verified peer and host jobs, except approval notices. A human's own request text and approval notices stay visible as `message.user`. No HTTP route passes either option, and nothing in an input payload can set it. Older ledgers keep their agent `message.user` rows; history renders them as provenance (`author.kind`, `internal`), never as text the owner typed.

A turn whose starting input is internal is internal as a whole. While it runs, the host marks every event appended to that stream with `internal: true`: turn start and completion, agent text, tool calls and results, thinking, drafts and errors. The marking comes from the turn's origin at append time (`Ledger.internalTurn`, set by the server), never from model or tool content. Approvals and questions (`approval.requested`, `approval.resolved`, `question.asked`, `question.answered`, `question.cancelled`) stay visible and unflagged, so the owner can still act on them. `approval.requested` carries the gated call's `tool` and `input`, so the owner never approves blind even though the `tool.call` itself stays internal. Whoever doesn't decide gets the event [without the input](factory-team.md#asks-and-approvals-in-a-chat). A human input joining the turn ends the scope, and everything after it is visible. A notice steered into a human-started turn hides only its own `message.user`. A handoff or compaction summary that covers internal events is internal too. Factory delivery receipts (`ext.agent.sent`, `ext.agent.delivered`) are always internal.

**What an Orchestrator tells the person of its chat.** An Orchestrator hears about finished work in turns like these, so it has one way to say something to the person whose chat it is: the tool `chat_tell` ([chatTell.ts](../packages/cli/src/chatTell.ts)). The host appends the text as an ordinary `message.agent` that is not internal (`shown`, an option of `Ledger.append` that only the host can set). It is in the chat at once, after a reload and in every app, also an older one. The call, its result and everything else in the turn stay internal. The `turn.completed` of that turn is visible too, because an app that shows a message of a turn waits for the end of that turn. The tool writes only into the chat of the Orchestrator that calls it, so a report about a teammate's job is in the teammate's chat. In a turn whose words show anyway it sends nothing. What a person writes in that chat while such a turn runs doesn't join it, because the turn may only coordinate. It gets a turn of its own right after, and all of that one shows. In the chat of any other agent it joins, and what the agent writes from then on shows. Other agents don't have it: what the owner reads from them is `ownerText`.

LM keeps what a person orders in an Orchestrator's chat in `chat_orders` in factory.db: each task that the Orchestrator creates or reopens in a turn that the person started, but not the parts of a job that is already there. That Orchestrator also hears how a reopened task stands if another agent created it. After a turn in which the Orchestrator heard that such a task is done or cancelled:

- The person saw something from it in that turn, or closed the task themselves: settled.
- They saw nothing: LM asks the Orchestrator once, with a wake for that task and the reason `untold`. "Nothing to tell" is a full answer. It just ends the turn.
- The turn failed, also when it was tried again: the chat shows a failed turn that names the job and points to its card. This also holds for a job that is still open.

A blocked job doesn't lead to the question. The Orchestrator solves it or puts it before the owner on its card. Tasks from before this change have no row, and messages that were internal stay internal. An older host ignores the table.

The server keeps internal events in the audit ledger and filters them out of live socket fan-out, socket replay, drafts and the directory `events` count. Status reports a turn with no human input as running, with `requestedBy: "queue"` and the detail "working on a Queue task", never peer text. The UI hides any event with `internal === true`, except the approval and question kinds, which it always shows.

### Keyed owner sends to an agent

Normal chat uses the durable job key and the server's steering receipts. References to a task or a Queue steer in the recovery cases below apply to previously persisted deliveries and scripted task intake.

An owner message to a Factory agent's chat may carry a `requestKey` (see DESIGN.md, Send identity). The agent inbox keeps the key, the body digest and the queue time on the owner's job row (nullable `jobs.request_key`, `jobs.digest`, `jobs.queued_at`). This covers every branch: a plain job, an image job, the steer job on the task being delivered, and the job owed for a new task. The job delivers through `submit(..., { requestKey })`, so its `message.user` carries the key. A send that joins the running turn has a job too (status `steering`), so a restart can't lose it ([after a restart](#after-a-restart)). Only a steer of a Queue record goes through `steerInput()`. Agent, peer, wake, notice and internal jobs never carry a key.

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

A keyed job stays owed until its input is on the ledger. At a host stop, a running keyed job stays `running`. The next host requeues it under the same id and key, unless the ledger already shows its `message.user`, in which case its turn [goes on](#after-a-restart). An image job from an agent's chat keeps its images with it. One without saved images, from an older host or from scripted task intake, is dropped once as `failed`.

Drops are reported exactly once. The inbox calls `inputDropped(..., "failed")` only for a job the host never received: one refused or failed before `submit`. From hand-over on, the server reports a turn that ended without appending the input. Shutdown drops nothing.

### Tool lists after a restart

A Codex thread registers its dynamic tools only at `thread/start`, and `thread/resume` takes none. AutoEngine saves a fingerprint of the tool list (names and input schemas, including deferred tools) with each native session. When a Codex session's fingerprint differs from the current list, or the session predates fingerprints, the next turn starts a fresh native session with the usual ledger handoff. Claude rebuilds its MCP bridge every run and keeps resuming.

These changes wake a worker:

- assignment or reassignment, for the new assignee
- a message, for the named workers, or else the assignee, or the requesting agent when the assignee writes
- `blocked`, `in_review`, `done`, `cancelled` or a result, for the requesting agent
- `done` on a child, for the parent's assignee
- `cancelled`, for the assignee
- `wait_over`, for the assignee of a `blocked` task, when the last of the tasks in its `waitingFor` is closed
- `wait_cancelled`, the same, when at least one of those tasks was cancelled
- `stuck`, for the agent that handed out jobs that are no longer moving
- `long_running`, for the agent that handed out a job whose agent has only waited for a running command for ten minutes
- `noticed`, for the coordinator, when an agent created a self-started task that nobody has. Once per task
- `own`, for the agent that gave itself a task, when LM starts it
- `waits_for_answer`, for the agent that handed out a job that has waited three minutes for the owner's approval or answer

The host checks every 5 seconds whether a blocked task has nothing left to wait for. It then writes one note on that task that says which tasks are done and which were cancelled, and wakes the assignee. That happens once each time the last of them closes. It makes no difference who closed it, or whether it was closed before the task named it. There is no wake while another named task is open, while the task is `paused` or waits for a person, or while the assignee is on it or has a turn for it in line. The task stays `blocked` until the agent changes that: closed does not always mean free, so the agent checks what it needs itself. If several agents waited for the same task, all of them are woken. To have an order, the later one names the earlier one in its `waitingFor`. The turn runs for the person that the waiting task is for, not for whoever closed the other one. A team of one agent gets no such wake.

The host looks for stuck jobs every 30 seconds. A blocked job is stuck when none of the tasks in its `waitingFor` is moving, or, if it names none, when no other job handed out by the same agent for the same person is. A task moves while its worker works, has a command, tool or background job running, is about to start or waits for a person, or while something it waits for moves. A blocked job with nothing open left to wait for, whose agent has a turn for it that has not started, because of other work or because the machine has no room, counts like a queued job: it moves while any agent that works does. If nothing has started it, it is reported. Two jobs that wait for each other are found even while many others run. The report comes three minutes after the job was blocked, or after its agent was told that the wait is over. When nothing is blocked, it comes once every job has stood still for ten minutes. The host writes one note on a stuck task that lists the jobs, their state and what each waits for, and wakes the agent that handed them out. If nothing changes it repeats after 6 minutes, then 12, then 24, up to hourly. While the agent has not opened the task since the last such reminder and has read nothing else on the Queue either, no second one is sent, for these reports and for the two notes below. Once it reads any task again, the next one gets through. After a restart, or when the computer was asleep, every job gets its full time again. The host's own notes do not count as a change to a job. The check changes no status and stops no work.

The same check names two kinds of long waits, each once, and never calls them stuck. When an agent has done nothing for ten minutes but wait for a command, tool or background job, the job gets a note such as "Running bun test for 10 min. #3 waits for this job." The host sees when a command starts and ends, not what it prints, so the note says only how long it has been running. For a background job, that is since the agent began to wait for it. That note is also how two jobs are found when one of them waits for the other inside a running command. A turn that has waited three minutes for the owner gets "Waiting for the owner's approval for 3 min", unless the task is already flagged `needsOwner`. The name of a command comes from a fixed list of words ([shellCommandName.ts](../packages/cli/src/shellCommandName.ts)), so no argument, path or token reaches a note. Any other program is "a command".

Progress notes, claims, `in_progress`, urgency and tag changes wake no one. The actor is never woken by their own change. Only one notice per recipient and task is pending at a time, and later changes rewrite it. Human changes wake agents through that human's own job, after the same membership and capacity checks. These wakes are recorded in `task_wakes`, one per worker and task, and kept until delivered. A later wake keeps the newest revision and merges the reasons. The host tick delivers it once the inbox has room, with delivery key `task:<id>:wake:<worker>:r<revision>`. The wake job carries only the id, revision and reasons. A message body stays on the task, except for an owner message on the task a worker is delivering right now, which joins that live turn as steering.

Every turn's input starts with one line of LM's own: the task that the turn delivers and the worker's open tasks as `[id, revision, status, urgency, assignee, requester, needsOwner]`. A new conversation gets the first 30 of them and how many more there are, a running one only what is new, changed or closed ([factory.md](factory.md#instructions-and-lms-line-about-a-turn)). Task text never enters that line or the instructions.

## Work that waits for an account

When none of the accounts that a job may use has room, the job waits and goes on by itself as soon as one has ([accountWaits.ts](../packages/cli/src/accountWaits.ts)). It has not failed and is not blocked. Which accounts it may use never changes: a teammate's job waits for theirs. Everything is in the saved jobs (nullable `jobs.waits`: since when) and in the accounts' own records, so a restart or a Mac that slept through the reset makes no difference.

- **The owner's chat with the Orchestrator** waits for the owner's own accounts, also while a teammate shares one with room. The owner's other work goes on there ([which account a chat's text goes to](factory-team.md#which-account-a-chats-text-goes-to)).
- **Before a turn** the host asks the engine whether an account has room (`SessionEngine.room`). A turn that would find none never starts. The job keeps its place, and the same agent goes on with work of people whose accounts have room.
- **In the middle of a turn** the job goes on later like one that a restart cut off. The worker reads that the plan was used up and first checks what is already done. That counts as no failed try. An owner's answer is given again as it was, for its step only. A wake that the turn had not worked on comes again whole. So does a message that a person wrote to the turn and that it had not read yet.
- **When it goes on.** The host looks every 10 seconds, so also right after an account was connected or shared. That reads only the accounts' records. If the provider did not say when the plan has room again, the host asks the provider for the figures every 5 minutes, which uses no model. A Claude account whose usage can't be read is tried then.
- **In which order.** Whoever writes in the chat goes first, then the more urgent task. One agent starts, or a twelfth of them if there are more, and the next at each check of the host (5 seconds). If the first one finds the plan empty again, the others don't start. Jobs in line for an agent stay in line meanwhile.
- **What people read.** Only the person whose accounts they are reads which plan it is, until when, and that another account would help. Agents and everyone else read "This waits and goes on by itself. Only Kabir Singh can see why."
- **A person's message** stays in the list of waiting messages. `GET /session/:id/queue` gives its row `waits`: `text`, `since`, `connect`, `times`, `received` (its turn had begun, so it stands in the chat) and `ready`. Its author can take it back in both cases. A message that stood in the chat is then marked there, and the agent reads that nobody waits for the answer.
- **After more than a day** a message is not sent by itself. Its row says `ready`, and its author sends it with `POST /session/:id/queue/:requestKey/send` or takes it back. Jobs go on however long it took.

## Worker tools

`factory_tasks`, `factory_task` (`since` returns newer activity only), `factory_task_create`, `factory_task_update` (with optional `revision` for a compare-and-set), `factory_task_message`. Mutations accept a `request` key. A replay returns the same result, and the same key with a different body is refused. When `factory_task_update` sets a task to `done` and a registered Git worktree has the task's whole number in its folder's name, the answer lists it in `worktrees`, with a note to remove it or say why it stays. This is only a reminder: the host deletes nothing and never refuses the update for it. `factory_ask_owner` and `factory_withdraw_ask` file and take back an [ask](#asks-to-a-person). `factory_directory` lists the people of a project with more than one, and [their work](factory-team.md#who-works-on-what). `factory_send` gains an optional `task` to attach a message to a task.

### What a result leaves open

Agents name what they noticed at the end of a result, where nobody has to act on it. So when a worker closes a job and its result names open points, the answer to `factory_task_update` lists them in `openPoints` and asks once: does each still hold, what is the next step, and who takes it. A task or a post on the message board holds a point. "Nobody needs to act as long as …" is a full answer too, as a note on the task. The job stays closed whatever the answer is. The question comes once per job, and never with `--benchmark` or while no owner is there.

LM finds the points by the English words that such reports use, "Not done" or "Noticed" for example ([openPoints.ts](../packages/core/src/factory/openPoints.ts)). A result in another language, or one that says it differently, gets no question.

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

Every decision is computed on the host from the bearer. The owner sees and controls everything, and every task carries `caps` with all flags true. A member reads every task of the project: title, request, state, history, links, result and who asked for it. Other people appear by name, never by address.

What is between the owner and the agents stays out of their view: steps, the owner's questions and approvals, the state of the owner's reply, the owner's steering entries and the words written for the owner. A question or an approval put to one member isn't shown to another. What a call to a member's own MCP server would do isn't shown to the owner here either. Owner chat to a worker that is delivering a member's task becomes its own task instead of steering.

A member has a part in a task when any of these holds. Without one they can only read it:

- they are its requester or author, or agents opened it for them
- they are a watcher, which only their own create or comment makes them
- `visibility` is `"team"`, which only the owner or an admin can set
- they are an admin and the requester is a non-owner human

| Capability | Who |
| --- | --- |
| `canComment` | Anyone who has a part in the task, while it is not `done` or `cancelled` |
| `canCancel`, `canRetry` (`cancelled`/`blocked` → `queued`), `canEdit` (urgency and tags) | The requester, or an admin when the requester is a member |
| `canShare` (`visibility`) | Owner or admin |
| `canReassign`, `canResolve` (every other status, `result`, `note`, `needsOwner`) | Owner only |

A missing flag means false. A call without the capability gets `403 forbidden`. Member create allows exactly `request, title, assignee, urgency, tags, requestKey`, and `assignee` must be a Factory agent. It goes through the member-job path: `source:"member"`, a full inbox gives 503 and writes nothing, and membership and capacity are checked again at delivery. Create, comment and retry by a member need team capacity, otherwise `409 capacity_not_team` with nothing written. Cancel does not. A member's comment or retry that wakes an agent is a job authored by that member. `viewer` is `{role, canCreate, canEdit, reason?}`. Members get `workers` without `queuedJobs`.

Message activity with a single addressee also carries `recipient: {kind:"agent", id}` next to `to`. Anyone else, and any other Factory id, gets `404 {code:"factory_not_found"}`. Errors are `{error, code}` and every response is sent with `cache-control: no-store`.

```
GET   /factories/:f/tasks?scope=open|all&assignee=<id|none>&status=&tag=
      → {version:1, viewer:{canCreate,canEdit}, workers:[{id,name,running,paused,queuedJobs}], tasks:[Summary],
         agents:{working, max, problem?, paused?:[{from, to}]}}   (a teammate gets working only; paused: when the Mac slept, in ms)
GET   /factories/:f/tasks?scope=closed&limit=1..100&before=<cursor>&assignee=&status=done|cancelled&tag=
      → {tasks:[Summary], next: <cursor>|null}
GET   /factories/:f/tasks/:id → {version:1, task, request, activity, result}
POST  /factories/:f/tasks {request, title?, assignee?, urgency?, tags?, parent?, related?, requestKey}
      → 201 {task}; replay 200; changed body 409 conflict
PATCH /factories/:f/tasks/:id {revision, status?, assignee?, urgency?, tags?, needsOwner?, result?, note?, visibility?, title?, parent?, related?}
      → 200 {task}; stale 409 {code:"conflict", task}
POST  /factories/:f/tasks/:id/messages {text, requestKey, kind?: "message"|"note"|"steer"} → 201 {activity, task}
GET   /factories/:f/tasks/asks → {version:1, asks:[OwnerAsk]}   open ones put to the caller, oldest first
POST  /factories/:f/tasks/:id/asks/:ask/answer {answer} | {text} → {ask, task}; only the person it was put to
      `answer` is one of the ask's labels, `text` the owner's words; the same answer again 200; closed 409 ask_closed
```

A retitle (`title`, or `factory_task_update {title}`) is allowed for the owner, a member on a task they requested, and agents that are the task's requester, its assignee or a coordinator (no manager). It records `retitled {from, to}` for the caller, bumps the revision and wakes no one. `parent` (a task id or `null`) and `related` are owner-only over HTTP; members get `403 forbidden`.

`scope=closed` is the closed history: done and cancelled tasks, newest first (`updated DESC, id DESC`), 50 per page by default and at most 100. The cursor is opaque to clients (base64url of the last row's updated time and id). `next` is null on the last page, and a bad cursor or limit is `400 invalid`. Paging is keyset-based, so an update to a row already seen never shifts or repeats the next page; a row updated after it was paged past moves to the top of the history. `scope=open` and `scope=all` are unchanged. The worker tool `factory_tasks` takes `status: "closed"` (with `limit` and `before`) and returns the same `{tasks, next}`.

`Summary` also carries `message` and `caps`, plus `active: true` while the assignee's current turn is delivering that task. `askedBy` is the name of the person who asked for it, and is absent when that is the reader or nobody. Codes: `invalid` (400), `forbidden` (403), `factory_not_found`/`task_not_found` (404), `conflict`/`capacity_not_team`/`ask_closed` (409), `provider_unavailable` (503), `internal` (500). Fixture: [task-queue.json](../packages/core/test/fixtures/task-queue.json). Board feed fixtures (a root with two children plus an unrelated task, 60 closed plus 3 open with the first closed page, a legacy 2,000-character request, a retitled explicit title, a blocker, a member view): [task-queue-feed.json](../packages/core/test/fixtures/task-queue-feed.json), produced by `taskQueue.feedFixtures.test.ts` through the real routes (regenerate with `UPDATE_FIXTURES=1`).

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
DROP TABLE IF EXISTS owner_asks;
COMMIT;
```

Queue-only history, results, tags and links are lost in a downgrade. Legacy rows, events, cursors and sessions are unaffected. The texts for the owner (`tasks.about`, `tasks.owner_text`) are lost too. The added `events.attributed`, `events.activity`, `events.reason`, `events.initiator`, `events.post`, `tasks.initiator`, `tasks.initiator_factory`, agents.db `jobs.initiator` and `jobs.initiator_factory`, monitors.db `monitors.initiator`, agents.db `jobs.attempts`, `jobs.request_key`, `jobs.digest` and `jobs.queued_at`, factory.db `task_deliveries.request_key` and `task_deliveries.digest`, `tasks.owner_reply`, and ledger `events.internal` columns are nullable and ignored by older hosts. `owner_asks.asked_of` is nullable as well: a host from before it shows a teammate's open question to the owner, and `person_seen` in team.db is ignored. The added table `owner_asks` is ignored too: an older host shows no open ask, and the owner's flag on its task stays set until someone clears it. An older host's projection skips `ext.queue.wake` and `ext.owner.ask` events, and it delivers a still-queued wake job as its reference text. An older host ignores the keyed columns, never takes a `removed` job, and delivers a queued keyed job or an owed keyed delivery without its key. An older host does not attribute work to an initiator. An older server would show internal inputs again.

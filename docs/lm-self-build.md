# Developing LM with LM

Use a clean checkout with Bun dependencies installed and an existing personal account. Launch this checkout's executable from the project you want LM to work on. Check the host first. If a host is already running, arrange a restart after its jobs finish. A service installed at login uses the options saved at installation.

```sh
./loxomi agents start --local-only
./loxomi agents status
./loxomi agents status --summary
./loxomi send orchestrator "Check the current worker roster and report who is idle."
```

The status rows show `personalCodingTools` and `ownerIntake`. The summary counts live agents, waits and queued messages separately from internal notices. Queue tasks have their own lifecycle. Existing chat records and tasks stay intact. Start a new disposable Factory with `./loxomi factory init --defaults` if the checkout doesn't have one. Run `./loxomi agents stop` to end that test host.

## Native tools

On personal coding turns, including verified assignments from the owner, LM provides coordination and the provider supplies the shell, file tools and permission decisions. Claude Code uses Auto and the CLI settings. Codex loads the selected account's CLI profile. Their configured integrations can run. LM relays outstanding native command or file approval requests and records tool names and phases. A rejection stays rejected. Neither provider is guaranteed to run every command silently.

Coordination-only turns, read-only workers, member and team accounts retain the dispatcher. Switching between execution modes starts a fresh provider context with the LM handoff. This is the default since `--native-tools` became a no-op. It does not change global permissions. Local-only skips the remote connector. It still requires access to the model provider.

### Benchmark with the CLI's own tools

From an initialized test Factory, start the host in benchmark mode.

```sh
./loxomi serve --agents --benchmark --effort max --default-access coding --port 0
```

Personal Codex and Claude Code turns use the CLI's own file and shell tools. LM keeps task assignment, messaging and completion tracking. Codex uses its `workspace-write` sandbox with shell networking off and `never` for approvals. A command that needs escalation is declined without prompting. The adapter checks the effective sandbox before sending a turn. Claude Code uses its own sandbox with no network, no user settings and no prompts.

Record the chosen setup alongside each score. A run with these flags still has LM role instructions and Queue tools. Keep direct `codex exec` results separate.

## Repeatable exercise

1. Work on an isolated project with a clean base. Give Orchestrator the expected behavior, history, ownership boundaries and acceptance command. Ask it to dispatch independent work together and return each result through Queue.
2. Ask one worker to implement a small pure function and another to write tests against the same interface in a different file. Use separate branches when edits may overlap. Require an explicit task title, named worker, test evidence and outcome.
3. Check the branches or changed files and run the combined tests independently. A finished chat turn or an empty inbox alone cannot prove the work passed. Preserve human review for publishing or merging changes.
4. Measure start times, overlap, time to verified results, interruptions and unanswered requests. Reproduce failures before escalating to a larger run.

LM authored the swarm summary and its tests in separate worktrees. The next exercise produced the worker availability ranking and five passing tests. For this second exercise the two worker turns overlapped for 87.356 seconds. A status question and an acknowledgement created zero tasks. Two coding requests with two independent deliverables each produced four explicitly titled, completed tasks.

## Batch dispatch and silent workers

Give Orchestrator one message with the requested outcomes, anything the workers must share, and how to check the result. You can paste the whole list into its chat. From a checkout connected to the host, the CLI equivalent is

```sh
./loxomi send orchestrator "$(cat work-list.txt)"
```

For example, lead with this instruction before the list.

> Group the work by dependency. Dispatch independent outcomes together with factory_dispatch. Give each worker its own files, context, and a check to run. Use the current roster. Record decisions and results on the Queue. Run the combined checks before reporting what passed and what is blocked.

Only include the material you want to send. The host adds workers for a batch by itself, up to its limit. State a number only to set how many new workers Orchestrator may create. With `serve --agents --benchmark`, the submitted request is a parent Queue task. The same batch tool is available for independent children. Regular chat still leaves ordinary messages outside the Queue.

For independent outcomes, Orchestrator can call `factory_dispatch` once. Each job has a title of at most 60 characters, outcome, relevant history, coordination boundaries, verification step and an ordered list of eligible worker IDs. Optional fields include a preferred model and an existing parent task. The host matches available workers across the whole batch, moving flexible assignments to preserve specialist capacity. Matching favors preferred configured models. Model suggestions do not override account settings. A dispatch receipt identifies the assigned worker, configured model, task and event. Actual model selection is recorded in the engine ledger.

Only independent jobs belong in one batch. Dispatch a dependent change after its prerequisite has passed verification. The host adds a worker for each job that would otherwise wait, until it has as many batch workers as `--parallel-workers` allows. An explicit `spawnLimit` (0–200) replaces that limit for one batch. A new worker inherits its Factory worker role and default model and reads the task's instructions and history. The host runs up to eight of those workers concurrently by default. Tune that number with `agents start --parallel-workers N`. Existing agents remain available to coordinate. New identities persist and can be named in later candidate lists.

Give each independent outcome its own job, even when there are more jobs than workers. Jobs beyond the free and new workers wait in line as unassigned Queue tasks. When a worker becomes free, the host gives it the oldest waiting job that lists it as a candidate. Workers added for a batch also take that batch's waiting jobs. A job with a single candidate always waits for that worker, which keeps jobs in order when one must follow another. The receipt shows such a job with no worker and the candidates it is waiting for. A waiting job that someone claims, reassigns or closes leaves the line, and a blocked one keeps its place. The line survives a restart. If no existing or new worker is eligible for a job, the entire batch is refused before any work starts. A successful batch commits tasks and notifications together. Retrying with the same request and identical content returns the same assignments. On restart the host can drain pending events. An assignment with no activity for a minute and an idle worker is marked blocked once and returned to its requester for inspection. This applies to new agent assignments. Pending deliveries, active work, pauses, open children, approvals and owner questions are excluded. A silent turn alone cannot prove whether a change took effect. The host never blindly repeats it. Agents decide for themselves and record the decision on the task. A worker that cannot decide marks its task blocked with the question for Orchestrator. Only Orchestrator can set needsOwner, for the owner's own sign-in, payment or permission. `ask_user` works only in a turn that a person started.

When jobs wait for each other, or every job left has gone quiet, the host wakes the agent that handed them out with a note that says who waits for what. Name the tasks a blocked job depends on in `waitingFor`, so the host finds two deadlocked jobs even while many others are running. With `--benchmark` nobody is there to answer, so LM refuses actions that need approval at once, offers no `ask_user` and refuses `needsOwner`. Agents decide within what they may do, or close a job with what is missing.

Every job starts in a clean conversation, so its text must hold all the context it needs. Reopen or message a task to continue its conversation.

A worker checks its own job. Orchestrator orders at most one separate check of a job, and sends work back only for a stated requirement it fails.

Run `bun test packages/cli/test/taskQueue.host.test.ts -t 'benchmark intake keeps|one batch|dispatch matches'` to exercise the real host and SQLite Queue with simulated providers. The benchmark test holds each worker until both have started. It verifies that both completed outcomes belong to the original request. The 100-worker case requires 100 unique tasks and completions with a peak of 12 concurrent workers. It measures host scheduling and does not establish live provider capacity or coding accuracy.

In a separate live check, Orchestrator invoked `factory_dispatch` once. The two worker turns began three milliseconds apart. Claude Opus 5.5 verified the five ranking tests and GPT-6.3 Astra independently checked the ranking and missing-data semantics. Both returned evidence and marked their tasks done. The owner turn through the final coordinator response took 65.3 seconds, with zero approval prompts, zero pending notices and five idle agents at the end. This was a two-worker integration check.

## Limitations

The CLI executable comes from the checkout used to launch it. Existing installations do not update automatically. Steering stays separate from tool data. When the provider cannot accept a mid-turn steer, a follow-up may wait for the next input. The [Terminal-Bench plan](lm-benchmark-plan.md) separates model performance from host throughput.

---
name: dispatch-work
description: "Use when delegating implementation, splitting work between peers, recovering a blocked assignment or reconciling a request after a long conversation."
---

# Dispatch work

Find the latest owner request and existing task IDs. Read `factory_inbox`, including subsequent pages when necessary. Check `factory_directory` for a worker whose responsibilities match. An open task for the same goal is a reason to inspect its progress before assigning anything new.

## Decide who should do it

A coordinator assigns before investigating the repository or arranging a checkout. Each recipient handles its own Git commands. A hands-on worker can handle a focused request directly. Reuse a standing agent whose area matches. Call `factory_spawn` with a unique id, name and enduring responsibilities only for a responsibility that lasts beyond this work. A spawned worker receives its domain role, inherited reference files and skills, and its own instructions. Tell it which references matter. Creation alone queues no work. Check the directory before retrying an uncertain creation.

## Make the split

1. Define the observable result and cite the original task. Preserve mandatory constraints verbatim and label optional approaches. Name the integration owner. Agree on a check at the user-facing boundary, including failure cases and startup from the delivered files where relevant.
2. Give each writer a distinct boundary. For a shared interface, designate one producer, agree on an example and let consumers work from a fixture. Sequence changes to the same file.
3. Send independently actionable work together via `factory_dispatch`, one job per independent outcome. Put the longest jobs first. Name the standing agent that covers a job's area as its first candidate, even if it is busy: a free agent takes its own job, and otherwise another worker does it with that agent's rules. The host adds those workers and starts the jobs one after another, as the computer has memory and CPU to spare. The rest wait in line and start by themselves. Set `wait` only for a job that nobody else can do, such as a follow-up on a branch that agent still has open. Joining separate outcomes in one job makes the second wait behind the first while other workers sit idle. For a single owner use `factory_send` with kind `assign`. Include scope, dependencies, proof and a stable request key. Save the task IDs.
4. Treat delivery as queued. Confirm acceptance from the worker's update. For an amended requirement, send a message with the task ID. If an instruction invalidates the work, cancel first, confirm the writer has stopped and preserve its changes before replacing it.
5. For blocked work, name the missing fact or permission. Route it to the right participant. Avoid reassigning the same work to two writers while waiting.
6. Compare completion evidence to the acceptance conditions. Order a separate check of a job at most once, and send work back only for a stated requirement it fails. The worker reruns the failed check, and that settles it. Resolve conflicting claims against the actual candidate.

## Example brief

“Own the activity list rendering. The runtime engineer owns the event format. Agree on one repeated-event example directly with them. Keep user input stable during updates. Prove a duplicate event produces a single item. Return the changed paths, result and anything still dependent on the runtime.”

A delegation-only coordinator gives even a quick fix to a worker. A hands-on worker chooses whether additional help is useful.

---
name: dispatch-work
description: "Use when delegating implementation, splitting work between peers, recovering a blocked assignment or reconciling a request after a long conversation."
---

# Dispatch work

Find the latest owner request and existing task IDs. Read `factory_inbox`, including subsequent pages when necessary. Check `factory_directory` for a worker whose responsibilities match. An open task for the same goal is a reason to inspect its progress before assigning anything new.

## Decide who should do it

A coordinator assigns before investigating the repository or arranging a checkout. Each recipient handles its own Git commands. A hands-on lead can handle a focused request directly. For repeated work, high load or parallel scopes, reuse an available specialist or call `factory_spawn` with a unique id, name and enduring responsibilities. A spawned worker receives its domain role, inherited reference files and skills, and its own instructions. Tell it which references matter. Creation alone queues no work. Check the directory before retrying an uncertain creation.

## Make the split

1. Define the observable result in one sentence. Identify the component, expected proof and who owns integration.
2. Give each writer a distinct boundary. For a shared interface, designate one producer, agree on an example and let consumers work from a fixture. Sequence changes to the same file.
3. Use `factory_send` with kind `assign`. Include the outcome, scope, base revision if known, constraints, dependencies, verification and return format. Use a stable request key for this dispatch. Save the returned task ID.
4. Treat delivery as queued. Confirm acceptance from the worker's update. For an amended requirement, send a message with the task ID. If an instruction invalidates the work, cancel first, confirm the writer has stopped and preserve its changes before replacing it.
5. For blocked work, name the missing fact or permission. Route it to the right participant. Avoid reassigning the same work to two writers while waiting.
6. Compare completion evidence to the acceptance conditions. Commission a focused follow-up for a demonstrated gap. Resolve conflicting claims against the actual candidate.

## Example brief

“Own the activity list rendering. The runtime engineer owns the event format. Agree on one repeated-event example directly with them. Keep user input stable during updates. Prove a duplicate event produces a single item. Return the changed paths, result and anything still dependent on the runtime.”

A delegation-only coordinator gives even a quick fix to a worker. A hands-on lead chooses whether additional help is useful.

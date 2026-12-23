# LM factory core

The [software factory](../templates/software-factory/README.md) is a template. The [core](../packages/core/src/factory/index.ts) knows about members, roles, assignments, messages and personal instructions. It has no reserved coordinator name or software-specific role. The CLI supports `factory init` and `factory inspect`. `lm agents start` creates the template's team in a fresh workspace and loads its members. Workspaces that already have agents keep their roster. The software team LM shipped before, with fixed leads, is now a [test fixture](../packages/core/test/fixtures/lead-team).

## Design judgment

A new Factory starts with an orchestrator and a setup agent, and no fixed leads. A fixed split such as frontend and backend fits some projects and gets in the way of others, and a lead who has to pass on every change spends time briefing another worker and checking the same facts. The host gives each job its own worker in a clean conversation, so ordinary work needs no team in place first.

A standing agent earns its place with a responsibility that lasts: something to check on a schedule, or an area that comes back often and takes long to learn again. The setup agent decides which ones a project needs from its repository and the owner's past sessions, and each one must point to evidence.

Keep one accountable recipient for each assignment. Let agents exchange facts directly. Otherwise a busy coordinator has to relay every API question and each relay risks losing a constraint. Separate who assigns a task from who can revise a person's enduring instructions.

Measure this design by how often a request needs rework, how long jobs wait, how often two writers collide, how many reported problems were real, and whether delivered evidence matches the request.

## Setup

`lm agents start` creates the Factory if the workspace has none. It counts every account the host can run turns on: setup tokens, Codex accounts, Claude sign-ins and the existing Codex login, kept by the host's `--mode`, `--account` and `--tags`. With one kind, every agent uses a model that provider runs (Claude Opus 5.6 or GPT-6.3-Astra). With both, the team gets the template's mix. A team created before any account was connected gets the template's models and takes the models of the first accounts the running host sees, once, unless someone changed them first. The code is `ensureFactory` and `repickModels` in [factoryInit.ts](../packages/cli/src/factoryInit.ts).

At its first start the host creates one Queue task for the agent whose role has `"execution": "staff"`, and a [monitor](monitors.md) that wakes it every 14 days to review the team. Both happen once per Factory. Benchmark runs (`--benchmark`) skip them. Until the host has an account that can run that agent's model, the task waits, blocked with a note that starts "Waiting for an account". The host looks again every 10 seconds, and when one is connected it puts the task back in the queue and delivers it, with no retry needed. The code is `startSetup` and `holdSetup` in [roles.ts](../packages/cli/src/roles.ts), and what the agent does is in its [instructions](../templates/software-factory/agents/setup/AGENT.md).

A role's `execution` decides what its agents get:

| `execution` | Does | Gets dispatched jobs | Extra tools |
| --- | --- | --- | --- |
| `hands-on` (default) | The work | Yes | |
| `delegate` | Hands work out | No | `factory_retire` for the top coordinator |
| `watch` | Checks things on a schedule and reports | No | `factory_report`. No `factory_spawn`, and Claude Code's file editing tools are off |
| `staff` | Creates and retires standing agents | No | `past_sessions`, `factory_team`, `factory_retire`, `factory_report`, and `factory_revise` for the agents it created |

A role's `effort` sets how hard its agents think, unless the owner chose something else for an agent.

- **`factory_spawn`** takes an optional `role` (hands-on or watch) and `monitors`, each every 1 minute to 30 days or once at a time. The host checks the schedule before it creates anything, and the first check runs right away. The new agent and its monitors work on the running host, with no restart. There is no limit on the number of agents.
- **`factory_retire`** ends an agent created in this Factory. Its monitors are removed, its conversation stays in the ledger, and its ID is not used again. It is refused while the agent has open work.
- **`factory_report`** files a problem under a key. One key keeps one task, assigned to the coordinator with the tag `finding`:

| State of the last task with this key | A new report |
| --- | --- |
| Open | Adds a note and wakes no one, unless the urgency went up |
| Done | Creates a new task related to the old one |
| Cancelled | Creates nothing. The reply gives the reason, so the agent learns it was dismissed |

A finding that nobody works on or decides goes back to the coordinator after 3 minutes, then ever more rarely, up to once an hour.

- **`past_sessions`** reads the owner's Claude Code sessions (`~/.claude/projects`) and Codex sessions (`~/.codex/sessions` and `archived_sessions`) of this project: the repository, its worktrees, and Codex sessions in another clone with the same `origin`. It writes one short file per session and an index into `past-sessions` in the workspace's private agent directory, replacing earlier ones. They hold the owner's messages, how each was answered, and the most used commands and files. Tool output, subagents, runs started by a program (LM's own agents included), machine messages and values that look like credentials are left out. The code is in [pastSessions.ts](../packages/cli/src/pastSessions.ts).

A watcher is told to change nothing, and its file editing tools are off with Claude Code. Its shell still runs under the owner's normal permissions, so this is not a sandbox.

## Runtime boundaries

| Concern | Source of truth |
| --- | --- |
| Persistent identity | Factory instance ID and stable member ID. The display name is editable |
| Operating behavior | Shared instructions, role, personal instructions and current open task identifiers |
| Project conventions | Supplied separately by the normal project reader |
| Reusable procedures | Shared, role and agent-specific skill catalogs. Only descriptions are included up front |
| Reference documents | Named text files in the member's directory, returned on demand |
| Work in progress | SQLite tasks and events with an immutable issuer and worker |
| Authority to change instructions | Authenticated session binding, explicit edit grant, direct reporting relationship and revision check |
| Native conversation | The provider's own session, one per delegated job plus one for the worker's own chat. Setting a role requires no LM compaction or handoff |

### From request to result

1. The host explicitly loads an owner-selected factory root. Use a private database per initialized factory and one active dispatcher per database. Keep the active definitions and database outside worker-writable project roots.
2. For an authenticated agent and its session, call `runtime.bind(id, sessionId)`. Supply the returned tools, role instructions and turn policy to the agent loop. Pass the configured model to the CLI's `native` builder as the final parameter. The model selector gives a later explicit owner selection precedence.
3. The runtime composes the current role at the start of each turn. Open task metadata summarizes identity and status. Peer-supplied text stays in messages or tool results. A provider may compact a long turn internally. This design cannot guarantee behavior inside a provider turn or force a model to obey every instruction.
4. `factory_send` records a message or a queued task. Reuse the same request key for an identical retry. A new worker receives its own identity via `factory_spawn`. The host supplies an independent session and schedules it on demand. Creating the identity itself makes no model call.
5. The dispatcher calls `deliverNext(id, enqueue)`. Enqueue the event under the verified peer identity and durably record its ID before resolving. The cursor advances only after success. Deduplicate by factory and event ID if a process stops between enqueue and acknowledgement. Drain recipients independently and serialize turns for a single session.
6. Workers accept, block, resume and complete tasks through `factory_update`. The issuer can cancel. Terminal reports return to the issuer even when a different agent manages the worker. A report is evidence to evaluate. It cannot grant owner approval.
7. To revise a direct report, read `factory_prompt` and send `factory_revise` with the expected revision, full new personal instructions and reason. The host retains the source hash and history. To revert, submit the previous content as a new revision. Revision zero is the original personal Markdown. The owner can reconcile a changed base file through the trusted host API.

### Minimal host wiring

```ts
const runtime = new FactoryRuntime(loadFactory(factoryDirectory), privateDatabase)
const binding = runtime.bind(verifiedMemberId, sessionId)
const provider = native(owner, checkout, sessionScope, acceptsVerifiedDelivery, binding.model)
const loop = new AgentLoop({
  ...sessionOptions,
  sessionId,
  agent: { kind: "agent", id: verifiedMemberId },
  provider,
  tools: [...projectTools, ...binding.tools],
  roleInstructions: binding.roleInstructions,
  turnPolicy: binding.turnPolicy,
})
```

Use a scope that uniquely identifies the factory and member. Host APIs such as `revise(null, ...)` are trusted entry points for an authenticated owner. Expose only session-bound tools to the model. Store owner answers independently and relate approvals to the exact action. A peer's description of an approval is insufficient.

The local software factory uses Git commands through the workspace shell. The worker chooses when to create its checkout after dispatch. The template’s Git setting only applies inside a writable sandbox on a verified assignment or owner turn. Forced updates to remote main use the ordinary owner approval path.

For other hosts, the optional `WorktreeService` receives the verified agent, session, operation and task. Every role gets the same interface. The service is responsible for an authorized Git root, pinned base, durable lease, checkout attachment, clean-release checks and retaining unmerged work. Without a host service the tool is omitted. The tests use a recording service. The current CLI host uses the local workspace policy and does not supply a dedicated Git lease service.

### Integration status and checks

The CLI host binds factory members to native sessions, publishes new workers, queues peer events and supports owner prompt revisions. The workspace factory sits under the private LM agent directory alongside the durable queue. Old sessions and prompt databases are preserved in the reset backup. For a standalone definition use `lm factory init DIR`, then select it with `lm factory init --template DIR` in a fresh workspace.

Run `bun run typecheck` and `bun test packages/core/test/factory.test.ts packages/core/test/factory.flow.test.ts packages/cli/test/factoryInit.test.ts packages/cli/test/factorySetup.test.ts`. The [multi-agent simulation](../packages/core/test/factory.flow.test.ts) drives real agent loops with scripted providers. The [core tests](../packages/core/test/factory.test.ts) cover name independence, separate teams, inheritance, restart, task retries, session binding, permissions and native adapter inputs. These tests establish wiring. To evaluate model behavior later, compare matched prompts on the same revision with the same model, effort and tools, including a resumed task and a blocked worker. Check for actual delegation, duplicate work and the quality of the user's outcome.

## Research applied

[Codex custom agents](https://learn.chatgpt.com/docs/agent-configuration/subagents) and [Claude Code subagents](https://code.claude.com/docs/en/sub-agents) support giving a specialist durable instructions. LM uses its own member definitions so the same roster can run on either provider. [Codex project instructions](https://learn.chatgpt.com/docs/agent-configuration/agents-md) and [Claude Code project memory](https://code.claude.com/docs/en/memory) address a separate need shared by people working in the same codebase.

The [Agent Skills format](https://agentskills.io/specification) and [Codex skills](https://learn.chatgpt.com/docs/build-skills) inform the catalog and on-demand procedures. The [skill authoring guidance](https://agentskills.io/skill-creation/best-practices) and [evaluation guidance](https://agentskills.io/skill-creation/evaluating-skills) inform the trigger descriptions, concrete examples and paired behavior checks. LM's `AGENT.md`, `ROLE.md` and `factory.json` are conventions of this implementation.

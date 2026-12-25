# LM software factory

This is an editable team definition. It works in any repository. Each member keeps its own instructions, references, procedures and model. The repository supplies project conventions separately.

## Starting team

| Member | Owns | Recommended model |
| --- | --- | --- |
| [Orchestrator](agents/orchestrator/AGENT.md) | Every request and reported problem. Delegates the work and verifies the result | Astra 6.3 |
| [Setup](agents/setup/AGENT.md) | Which standing agents the project has. Runs at max effort | Opus 5.6 |

There are no fixed leads. The host gives each job its own worker (Opus 5.6 by default), and the setup agent creates the rest of the team.

## What happens on the first start

`lm agents start` creates this team if the workspace has none, with models your connected accounts can run. The host then gives the setup agent one task, without a question or an approval:

1. It studies the repository and your past Claude Code and Codex sessions in it.
2. It decides which standing agents the project needs. Each one must point to evidence. There is no limit, and none is a valid answer.
3. It tries each check once, then creates the agent with its instructions and schedule. The first check runs right away.
4. If a check needs a login it does not have, it leaves that check out and lists the missing logins at the end of its result.

Every two weeks it reviews the team, retires agents that are not useful and adds one if a new need keeps coming back. Benchmark runs (`--benchmark`) skip setup.

A standing agent that finds a problem reports it with `factory_report`. Each problem is one task for the orchestrator, who has it fixed or dismisses it with a reason. Seeing the same problem again updates that task. See [monitors](../../docs/monitors.md).

## Initialize a copy yourself

Do this only to choose models or start from another team.

```sh
lm factory init
lm factory inspect
lm agents start
lm agents list
lm attach orchestrator
```

To inspect a running member's instructions, use `lm agents prompt orchestrator show`. A reset with `lm agents reset --all` stops active work, backs up the definitions and runtime, and archives the workspace's agent chats. The next start creates a fresh team. Reuse an existing team definition with `lm factory init --template PATH`.

An explicit destination creates a standalone template copy outside the active roster. For unattended setup, use `--defaults` or explicit choices:

```sh
lm factory init --defaults
lm factory init --model orchestrator=opus --workers opus
```

Use `--template PATH` with `init` to start from another team. A model name without a version, such as `opus`, means the newest one, and the exact model is written. The initializer validates LM's model names, assigns the new factory a unique ID and writes an independent copy. It leaves running agents alone. `inspect` renders the files on disk. Live personal prompt revisions are stored separately by the core.

## Personalize a member

Open [the Orchestrator folder](agents/orchestrator). The same layout works for any member.

| File | What to put there | When it is used |
| --- | --- | --- |
| `agent.json` | Stable ID, display name, role, manager, extra skill names, optional model, worker role and editing grant | Loading the roster |
| `AGENT.md` | Personal responsibilities, decisions and quality standards | Every turn, unless a newer personal revision is active |
| `files/<name>.md` | Reference material as UTF-8 text files, directly under `files/` | By filename through `factory_file` |
| `skills/<slug>/SKILL.md` | A procedure specific to this agent and its workers | Its name and description appear up front. The agent requests its body when relevant |

A worker inherits its manager's reference files and skills. It has its own personal instructions and conversation. Keep secrets and non-shareable files out of inherited directories.

Changes to the source files are picked up at the next host start. Texts you did not change follow the installed LM version, so an LM update also updates them. A text you changed stays, and LM's current version is added after it once it is newer than the one you changed. A team from your own template stays exactly as you wrote it. Prompt revisions made through the runtime apply when the next turn's instructions are composed. When the base Markdown changes under a saved revision, the owner must reconcile the two.

## Write useful instructions

1. Start with the decision the agent owns. “Keep a pending order recoverable after reconnect” gives an engineer something testable.
2. State when to act directly, when to ask a peer and when to delegate. Include what to do if a worker is blocked. Keep a rule that must survive a long conversation in the role or personal instructions.
3. Describe what evidence justifies accepting work. Explain one tricky failure when it changes a decision.
4. Move long procedures into skills and source material into files. Keep individual bug reports, job IDs and temporary exceptions in messages.

To create a new procedure, add `agents/<id>/skills/<slug>/SKILL.md`. Use a distinct lowercase slug. Include a trigger, a small procedure and an observable check.

```markdown
---
name: check-reconnect
description: "Use when a pending form can be interrupted by reconnecting or switching tabs."
---

Read the product guide's recovery section. Submit once, simulate a late reply
and check that a duplicate response leaves one result and preserves the draft.
Return the state sequence, assertion and any unverified cases.
```

## Reuse roles and create other factories

[factory.json](factory.json) defines roles, shared skills and the default model. [FACTORY.md](FACTORY.md) holds team conventions. [ROLE.md](roles/coordinator/ROLE.md) carries each role's enduring responsibilities. Add another member with a new folder and matching ID. Choose the role, manager and any extra skills. A role's "execution" says what it does with work: "delegate" hands it out, "hands-on" does it, "watch" checks something on a schedule and reports, "staff" creates and retires standing agents. Only hands-on workers get dispatched jobs. A role's "effort" sets how hard its agents think. A second coordinator can be called `boss` or any other valid ID. Creating a coordinator grants no automatic prompt access.

A manager with `permissions.editPrompts` set to `direct-reports` can revise the personal instructions of a member whose `reportsTo` points to it. This excludes its peers, parent, grandchildren and itself. Shared templates and reporting relationships remain owner configuration. A message or skill cannot grant that authority.

A manager with `permissions.manageEffort` set to `reports` can inspect and set the effort of its whole reporting tree, on the owner's own request or a verified assignment carrying it. Only the root coordinator can also set the Factory default with `@*`. The shipped orchestrator has this grant. A Factory installed before it existed gets it with `lm factory upgrade` (stop agents first; `--dry-run` shows the change). That command makes one change only: it adds `manageEffort: "reports"` to the root orchestrator when the key is absent. It never changes a value that is present, never touches another agent, and never restores any other key, so a permission you deleted stays deleted. To keep effort management off for good, set the value to `none`. Changes apply at the next host start.

## Assignment and Git defaults

The coordinator role has "execution" set to "delegate". It assigns work, consults its inbox, coordinates peers and maintains permitted instructions. On the owner's own message it also has the workers' shell and file tools, with the same sandbox, permission rules and approvals. Its role tells it to delegate by default, use the shell for quick checks and do the work itself when the owner asks. A turn started by a worker, peer, monitor or Queue message has coordination tools only, so no agent can make the coordinator run a command or edit a file. Other roles default to hands-on work.

With automatic review and a writable workspace, verified factory workers run local edits, builds and tests directly in the workspace sandbox. An active peer delivery can continue local work without acquiring the owner's credentials. Explicit permission rules still apply.

Set the optional "aws" field in the private factory.json to "local-cli" to use the installed AWS CLI with the local profile on owner-authorized tasks. Bash accepts pipes, redirects, command substitution and scripts. Processes in that task share read access to the AWS configuration, credentials and login caches. Only enable this in workspaces where you trust the code that runs. Other commands in a pipeline still follow their own policies.

This template selects "git" set to "autonomous" for trusted workspaces. The assigned agent uses the ordinary Git CLI inside the writable macOS workspace. Use a standalone Git command, git -C for a checkout or a chain of Git commands joined by &&. Keep other shell commands separate. An explicit force push to a feature branch proceeds directly. A force push targeting remote main requires owner approval. Explicitly name the destination to avoid ambiguity with implicit, matching or mirror pushes.

Agents can change repository Git state and use the host SSH agent for remote operations when available. Branch protections on your remote remain important. Explicit user policies, protected paths, read-only roles and remote authentication still apply. Omit the Git field or set it to "standard" to use ordinary shell review. Each active factory has its own copy of these settings.

The optional role field `workReferences` requires a GitHub target at the start of peer assignments and messages. `github-pr` accepts a PR URL, `owner/repo#42`, `PR #42` or the GitHub pulls queue URL. `github-actions` accepts an Actions URL or a workflow path under `.github/workflows/`. No shipped role uses it.

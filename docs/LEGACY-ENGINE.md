# Legacy provider engine

This page keeps the documentation of the original provider-based engine, which LM still runs with `lm --mode legacy`. It moved here from the root README. The commands below use `lm`, which the root README's install step puts on your PATH; `./loxomi` from the checkout is the same program. `lm config` and `lm gateway` always use the legacy engine. Other commands need `--mode legacy`. In legacy mode, durable state lives in `~/.secondaxis/` instead of `~/.loxomi/`. For LM itself, start with the [root README](../README.md) and the [LM guide](LOXOMI.md).

**A multiplayer-native, memory-native coding harness.**

The legacy engine is an agent harness built from the ground up around three things every existing harness (Claude Code, opencode, pi, Codex CLI) treats as an afterthought or ignores entirely:

1. **Multiplayer as a primitive.** A session is a shared, append-only event log with identity on every event — like a Slack channel with an agent in it, not a private REPL someone screen-shares. Multiple humans co-drive one agent, on a laptop (`lm serve --mode legacy` over LAN/tunnel) or hosted, with per-user attribution the model actually sees.
2. **Permissions that know who owns what.** Credentials, integrations, and write-access are *capabilities* owned by people, not by the session. If person B asks the agent to do something that requires person A's authority, the approval routes to A — durably, asynchronously, across devices. Sharing a session never means sharing your credentials.
3. **Memory as a layer-0 primitive — personal *and* org.** Not a retrieval hook calling a cloud service: the memory store is embedded in the binary (SQLite + local embeddings + local rerank), background reflection runs in-process when sessions go idle, and your memory is a file on your disk — portable and inspectable (`~/.secondaxis/memory.db`; `lm memory list --mode legacy` shows its always-on entries). It reaches the model as an identity card in the system prompt, mid-turn re-anchoring that survives compaction, and an org-scoped namespace that syncs between servers with privacy enforced at retrieval. Engineering memory ("tests need `PYTHONPATH=/app`") is first-class, not rejected. Cloud is an optional sync target, never a dependency.

And one thing every harness gets wrong on latency: **the sandbox is optional and lazy.** The agent loop talks to the model directly and answers in under a second; a workspace (local process, container, or remote sandbox) is leased only when a tool actually needs a filesystem — never as a precondition for saying hello.

## Getting started

```bash
lm config                # pick a provider, model, and key — once, on first run
lm --mode legacy         # durable chat; add `-c` to resume the last session
```

Provider settings resolve **env first, then `~/.secondaxis/config.json`**, so
`SECONDAXIS_*` variables (or a project `.env`, which Bun auto-loads) always win
over the stored file. With neither, chat runs the setup interview instead of
failing. `lm config show` reports what is in effect and where each value
came from.

Any OpenAI-compatible endpoint works — OpenAI, DeepSeek, Nebius, Together,
Groq, vLLM, Ollama — by giving setup its base URL and model id. Nothing is
hardcoded except three suggested Anthropic model ids, and that menu has a
free-text escape.

### Slash commands

Type `/` in chat to see everything available; the menu filters live as you
type and Tab completes. `/serve` promotes the session you are already in to
multiplayer without losing its history, and `/invite` mints a join link for it.

#### Attach a screenshot

In interactive chat or attach, drag a PNG, JPEG, GIF or WebP file into the
terminal. You can also paste its absolute path at the start of a message.
Add a caption and press Enter. The path stays editable until you send.

On macOS, if the terminal does not forward drops, type `/image` and press
Enter to choose a file. Review the path, add your question, then press Enter
again to send. An explicit path also works on other platforms.

```text
/image "/path/to/Screen Shot.png" What caused this error?
```

The client sends image bytes to the connected host and configured model.
Use a model that accepts images. Loxomi keeps the bytes in memory while the
message is queued and during its turn. Only numbered placeholders and your
caption enter the saved chat. Attach the file again to use it in a later
turn. The limit is four images per message, up to 5 MiB each.

#### Follow up while the agent works

In chat or `lm attach`, press **Enter** to steer an active turn with text.
The agent receives corrections in order at the next tool result or response
boundary. An idle agent starts a new turn. Questions still take your next
answer. Images and other participants' requests keep their own delivery path.

Press **Esc** to interrupt the current turn in the selected stream, even
while it waits on an approval or a question. Your draft stays in the editor.
Only the session owner can interrupt. Esc in the model picker closes the picker.
Completed actions stay in place. Ctrl+D on an empty line detaches from a host.

#### Set reasoning effort

Use `/effort` in chat or while attached to see the current settings. As the
session owner, use `/effort high` to change the current session or stream.
The next turn uses the new setting. A running turn keeps its original effort.
The session remembers the setting across reattachment.

On a host with named workers, the owner can use the same command from the
orchestrator. The orchestrator's `effort` tool accepts the same syntax.

| Command | Effect |
| --- | --- |
| `/effort @ci-agent` | Show the worker’s settings without starting a turn |
| `/effort @ci-agent claude max` | Change only the Claude setting for this worker |
| `/effort @ci-agent codex xhigh` | Change only the Codex setting for this worker |
| `/effort @ci-agent codex default` | Remove the Codex override and inherit the shared level |
| `/effort @ci-agent default` | Clear both overrides and the shared level |

Claude accepts `low`, `medium`, `high` and `max` in this harness. Codex accepts
`none`, `minimal`, `low`, `medium`, `high` and `xhigh`. Model support varies.
Setting a shared level replaces both overrides. Shared `max` maps to Claude
`max` and Codex `xhigh`. Shared `off` leaves Claude at its default and selects
Codex `none`. Generic OpenAI-compatible endpoints keep their existing shared
mapping of `max` to `high` and omit the effort field for `off`.

### Where things live

```
~/.secondaxis/
  config.json          provider, model, key (mode 0600)
  sessions.db          the event ledger — every session, chat and served alike
  memory.db            personal memory
  skills/<name>/SKILL.md   personal skills, loaded in every workspace
  scratch/<session>/   the agent's throwaway files, outside every workspace
  worktrees/           isolated git worktrees for parallel streams

<project>/.secondaxis/
  skills/<name>/SKILL.md   project skills, committed with the repo
                           (these override personal skills of the same name)
```

### Local approvals

Local chat, local serve (including parallel streams) and scripted runs load
developer settings at startup. Run `lm config show` to see the
effective mode. Restart the local process after changing settings.

- Loxomi reads Claude's `permissions` in personal and workspace
  `.claude/settings.json` and `settings.local.json`. Supported rules cover
  Bash, Read, Edit, Write and MCP. Project restrictions apply automatically.
  Project grants require `SECONDAXIS_TRUST_PROJECT_PERMISSIONS=1`.
- Loxomi reads the top-level Codex sandbox, approval and reviewer preferences
  in `~/.codex/config.toml`. It translates supported settings into local
  policy. Vendor review services and full permission profiles aren't imported.
- The local owner can use the native `ls` tool with an absolute directory
  path under their home directory, including projects in `~/.codex/worktrees`.
  It returns entry names only. Guests and delegated agents stay confined to
  the workspace. Symlinks, `..`, protected directories and the rest of the
  Codex profile remain blocked. Explicit read restrictions still apply.
  This listing permission does not grant access to file contents.
- In macOS workspace-write mode, approved shell commands can stage, commit,
  branch and merge in an existing Git checkout. Git gets the configured
  author name and email. The shell keeps its temporary home. Git config,
  hooks and credentials remain private. Existing approval rules and explicit
  file restrictions still apply.
- In the primary checkout, the local owner's shell can also read source files
  in registered linked worktrees of the same repository. Both Git pointers
  must agree. A linked session can update its own index and HEAD and the
  shared Git objects and refs. It cannot write to the primary checkout's
  index or source files. Explicit read-only mode still prevents Git writes.
- On macOS, subprocesses run under a Seatbelt profile with a minimal
  environment, temporary home, project and system tool reads, and no network.
  Workspace writes depend on the selected mode. A failed launch never retries
  on the host. On systems without this sandbox the owner must confirm each
  host command. A read-only Codex configuration blocks unsandboxed commands.
- Claude `auto` or Codex `approvals_reviewer="auto_review"` (also the older
  `guardian_subagent` value) enables a separate, tool-free request to the
  configured model provider for eligible owner actions. This uses provider
  quota and sends the current request, tool arguments and stated intent.
  `approvals_reviewer="user"` disables automatic review. Invalid, incomplete
  or timed-out reviews require human confirmation. An explicit deny, required
  confirmation, contract or capability-owner check still applies. A reviewer
  cannot grant host or network access. Scripted runs decline requests that
  require a person.
- Ask the agent for `approval_history` to check the current session's last
  20 tool calls. Only the local owner can request this metadata. It excludes
  tool arguments and outputs.

Hosted organization sessions retain their existing policy.

### Skills

A skill is a directory with a `SKILL.md` whose frontmatter carries `name` and
`description`. Only those two lines ride in the system prompt; the body loads
on demand. Add `command: true` and it also becomes a slash command you can run
yourself:

```markdown
---
name: standup
description: Write a terse daily standup from what I tell you
command: true
---

Turn the user's notes into exactly three lines, no preamble: …
```

Ask the agent to write one and it uses the `skill_save` tool, which writes to
the directories above — it cannot scatter skill files elsewhere.

### MCP servers

External integrations mount over MCP (stdio). Declare them in
`~/.secondaxis/config.json` under `mcpServers`, or per-project in
`.secondaxis/mcp.json` (project wins on a name collision, like skills):

```json
{
  "mcpServers": {
    "jira": { "command": "bun", "args": ["packages/mcp-mocks/src/jira.ts"] },
    "fireflies": {
      "type": "http",
      "url": "https://api.fireflies.ai/mcp",
      "headers": { "Authorization": "Bearer ${FIREFLIES_API_KEY}" }
    }
  }
}
```

Local servers run over stdio (`command`); remote ones over streamable HTTP
(`type: "http"` + `url`). `${VAR}` anywhere in a URL or header expands from the
environment — so the config file commits cleanly while the token stays in
`.env`, which is gitignored.

Each server's tools appear to the model as `mcp__<server>__<tool>`, and all of
them exercise one capability, `mcp:<server>`, **owned by the user who mounted
the server**. Solo, that costs nothing — self-use always proceeds. In a served
session it is the whole point: a guest asking the agent to use your Jira
routes an approval to *you* (`/approvals`, `/approve`, `/deny`), and the tool
result records who it executed as and which grant authorized it. A server that
fails to start costs its own tools, never the session.

`packages/mcp-mocks/` ships seeded mock servers — Slack, Jira, GitHub, Gmail —
real stdio MCP processes for exercising exactly that flow without real
credentials.

### The integration gateway

For anything past a laptop, MCP connections belong in their own plane:

```bash
lm gateway                    # prints a url + token
```

Add it to `.secondaxis/mcp.json` and sessions mount *through* it:

```json
{ "gateway": { "url": "http://127.0.0.1:7455", "token": "sgw_…" },
  "mcpServers": { "jira": { "command": "bun", "args": ["…"] } } }
```

The gateway registers mounts instantly and connects in the background —
sessions boot with zero MCP latency, and a call simply waits if its mount
isn't warm yet (await-on-use). One warm connection per integration serves
every session and agent; manifests are cached and served from memory. Each
mount is owned by a principal: the owner calls freely, and a non-owner call
must arrive carrying the grant the capability broker resolved — the harness
forwards `executedAs`/`authorizedBy` on every proxied call, and the gateway
writes its own append-only audit (`~/.secondaxis/gateway-audit.jsonl`), so
the authority chain survives the process boundary. Stated honestly: today the
gateway trusts its token-holding clients to report that chain truthfully —
it enforces the *shape* of authority and records everything; independently
verifiable grants are the planned next step, and that is the moment
"guardrails that hold" becomes an architectural property rather than an
in-process promise.

### Intent and contracts

Every consequential tool call (write, edit, bash, every mounted integration)
carries a `_intent` field — one line from the model on why it is making the
call, in the same forward pass, no extra round trip. The intent lands on the
ledger, and on approvals: the owner sees *"mcp:fireflies · 'pull last week's
transcript for the standup summary'"*, not just a capability name.

Contracts are the other half: capabilities say **who** may use a tool,
contracts say **how**. Bind them in `.secondaxis/contracts.json` (project) or
`~/.secondaxis/contracts.json` (personal — both apply, a project cannot drop
your personal contracts):

```json
{
  "contracts": [{
    "id": "human-voice",
    "tools": "mcp__gmail__send_email",
    "mode": "sign",
    "terms": "Emails must read like a human wrote them.",
    "checker": { "kind": "regex", "pattern": "as an ai|i hope this email finds you well",
                 "forbid": true, "field": "body" }
  }]
}
```

Contracts are discovered, not broadcast — the same progressive disclosure as
skills. A tool bound by a `sign` contract carries a ~10-token marker in its
definition (`[bound by contract: human-voice — sign before use]`) and is
**locked**: the model queries `contracts_for` to read the terms, signs with
`contract_sign` — restating the terms in its own words, which lands on the
ledger as `contract.signed` — and the tool unlocks for the session. Sign and
call fit in one turn, so the fast path costs no extra model rounds; a call on
a locked tool bounces with the full terms in the rejection, so a model that
skipped discovery (or lost it to compaction) recovers in one step. `inject`
contracts skip the ceremony and simply deliver their terms as the tool result
at the moment of action, once per session — instructions that arrive right
before the act get honored where system-prompt prose decays. `verify` runs a
checker — regex or a model judge — against every call's actual input and
bounces violations back with the reason (`contract.violation`); it is the
enforcing mode, and it never depends on how anything was phrased. A contract
may also name a `skill`, delivered with the terms. `/contracts` lists what is
bound.

Honesty note: a stated intent and a signed acknowledgment steer the model and
build the audit trail; they are not a sandbox. The mode that *enforces* is
`verify`, because it judges the action itself, and anything truly adversarial
belongs to the capability broker and OS-level isolation.

### What a guest can do

`read`, `write`, `edit`, and `ls` are confined to the workspace root. **`bash`
is not** — it runs with your user's privileges and can reach any path. That is
a deliberate choice for a local tool (see `workspace.ts`: path confinement is a
correctness guard against `..`, not a security boundary), but it changes
meaning the moment you `/invite` someone:

| Role | Can do |
|---|---|
| `viewer` | read the conversation |
| `driver` | everything the agent can, including `bash` as you, anywhere on your machine |

So invite a driver only if you would hand them a shell. Invite links expire
after 15 minutes, and the CLI says this out loud when you mint one. If you need
a stronger boundary than trust — an untrusted collaborator, a public tunnel —
run the harness in a container; that is the supported answer today, not a
per-guest tool restriction.

## Status

Design phase. Start here:

| Doc | What it covers |
|---|---|
| [`docs/DESIGN.md`](DESIGN.md) | Full architecture: event ledger, principals & capabilities, execution planes, memory fabric, agent core, extension surface, server & API |
| [`docs/RESEARCH.md`](RESEARCH.md) | What we learned from opencode, pi and LangChain/deepagents, and how it maps to this design |
| [`docs/TESTING.md`](TESTING.md) | The seven-layer test architecture: property-based core, generated authz matrix, memory fixtures, multiplayer simulation, fleet/protocol chaos, model-in-the-loop evals, perf gates |
| [`docs/ROADMAP.md`](ROADMAP.md) | Phased build plan (M0 → M5) |

## Positioning

The legacy engine competes directly with opencode as a developer-first terminal tool + headless server, and is embeddable as the agent engine for product workspaces (the way pi powers OpenClaw). It is small where pi is small (minimal prompt, few core tools, file-based extensions) and serverful where opencode is serverful (headless HTTP/WS server, OpenAPI SDK, TUI and web as equal clients) — and it is the only harness in the category with multi-user identity, owner-routed approvals, and an org memory layer.

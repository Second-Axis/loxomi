# Architecture & Design

> Status: v1 design, 2026-08-05. Companion docs: [`RESEARCH.md`](RESEARCH.md) (evidence base), [`ROADMAP.md`](ROADMAP.md) (build plan).

---

## 1. Goals and non-goals

### Goals

- **G1 — Instant first token.** A conversational turn that needs no filesystem must reach the model in the time it takes to open one HTTPS connection. No sandbox boot, no MCP handshakes, no 10k-token system prompt on the critical path.
- **G2 — Sandbox as a lease, not a precondition.** Execution environments (local process, container, remote microVM) attach lazily on the first tool call that needs one, and detach on idle. A session outlives any number of workspace attachments.
- **G3 — Multiplayer-native, local-first.** N humans + 1 agent in one session, with identity on every event, working on a laptop server just as well as hosted. No cloud control plane required for collaboration.
- **G4 — Per-user capability permissions.** Tool calls resolve to the *owner* of the authority they exercise. Approvals route to owners, persist durably, and can be resolved later, from another device, by the right person only.
- **G5 — Memory in the loop, as a layer-0 primitive.** Personal and org memory that the agent demonstrably uses: present in the system prompt, re-anchored mid-turn, compaction-safe, engineering-content-friendly, with failures surfaced instead of swallowed. The memory store is embedded in the binary (local embeddings, local search, in-process background reflection) — a core primitive on par with the session ledger, not a cloud service the harness calls (§8.0).
- **G6 — Best-in-class OSS developer tool.** Single binary (`secondaxis`), great TUI, web client on the same API, typed SDK, file-based extension surface, honest docs.

### Non-goals

- **Not a model.** The harness is provider-agnostic (Anthropic, Bedrock, OpenAI, local) via a thin provider layer.
- **Not an orchestration framework.** No graphs, no DAGs. One agent loop + subagents-as-tool, pi-style restraint.
- **No security theater.** In-process permission prompts are a steering and coordination mechanism, not a sandbox. Real isolation is an OS/VM boundary, stated plainly (§13).
- **Not a re-skin.** We do not fork opencode or pi (§2).

---

## 2. Decision record: build ground-up, don't fork

We evaluated forking opencode or pi. **Decision: ground-up core, adopting specific proven designs from each.**

**Why not fork opencode.** opencode has the best server surface in the category (headless Hono server, OpenAPI + SSE, generated SDK) — but its single-user assumption is structural, not incidental: one identity per server (issue #20067: `opencode web` on a shared host gives every visitor the same identity and the same provider credentials), auth is one shared Basic-auth password, permissions are per-agent/per-tool but never per-user, sharing is a read-only spectator mirror on their cloud, and there is no memory layer at all (their memory megathread is among the most-demanded open issues). Retrofitting identity means touching every table, every event, every permission check, and the whole share pipeline — while carrying a Go TUI + Bun server + Effect codebase we didn't write. The parts of opencode that are actually expensive to rebuild (provider plumbing) are not opencode's — they're the Vercel AI SDK and the models.dev catalog, both directly usable.

**Why not fork pi.** pi is the proof that the core is small (~300-token prompt, 4 tools, competitive on Terminal-Bench 2.0) and its session-tree and extension API are the best designed in the category — but it is deliberately, philosophically single-user and serverless ("if I don't need it, it won't be built"). There is no server, no identity, no permission system to extend; we'd be building all of this harness's actual substance anyway, inside someone else's opinionated repo.

**What we adopt** (detailed throughout):

| From | We take |
|---|---|
| pi | Minimal prompt + small core toolset; session as id/parentId event tree; file-based extensions/skills/prompt-templates with progressive disclosure; UI-free agent core with SDK/RPC/JSON escape hatches; branch-summary-on-abandon |
| opencode | Headless server + OpenAPI + event-stream + generated SDK shape; allow/ask/deny pattern-permission language; plugin hook naming; models.dev catalog + AI-SDK-style provider layer; `small_model` for grunt work |
| LangChain/deepagents | Middleware hook taxonomy (before/after model, wrap tool); interrupt/resume-over-durable-checkpoint approval pattern; namespace-tuple memory scoping; no-op todo tool as context engineering; verify-before-exit checklist middleware; offload-large-outputs-to-files |
| A production agent system we studied | The lessons §4–§9 encode: memory that stays in the loop and fails loudly, authorship the data model carries, approvals routed to the owner, lazy workspaces instead of warm pools, single-writer queue semantics |

**Stack:** TypeScript end-to-end. Server + core on Bun (single-binary compile, fast startup), TUI in TypeScript (opentui-class rendering; we will not repeat opencode's Go-TUI split), web client on the same API. SQLite embedded for the ledger. License: MIT + NO CLAUDE License (MITNC-1.0); see [`LICENSE`](../LICENSE).

---

## 3. System overview

```mermaid
flowchart LR
    subgraph clients [Clients]
        TUI[TUI]
        WEB[Web client]
        SDK[SDK / CI / embedders]
    end

    subgraph server [secondaxis server - one binary, runs anywhere]
        API[HTTP + WebSocket API]
        LEDGER[(Session ledger\nSQLite, append-only)]
        LOOP[Agent loop\n'conductor']
        CAP[Capability broker\n+ approval router]
        MEM[Memory fabric]
        EXT[Extension host]
    end

    subgraph workspaces [Workspaces - leased on demand]
        LOCAL[local: host process]
        CTR[container: Docker/Podman]
        REMOTE[remote: microVM / SSH]
    end

    MODEL[(Model providers\nAnthropic / Bedrock / OpenAI / local)]

    TUI --> API
    WEB --> API
    SDK --> API
    API <--> LEDGER
    LOOP <--> LEDGER
    LOOP --> MODEL
    LOOP --> CAP
    LOOP --> MEM
    LOOP -. grounded tools only .-> workspaces
    EXT --> LOOP
```

The load-bearing separation: **the agent loop talks to the model directly and owns no execution environment.** Workspaces are resources it leases. Clients are peers on one API; the TUI has no privileged path.

---

## 4. The session ledger

The single source of truth is an **append-only event log per session**, stored in SQLite, shaped as a tree (every event has `id` + `parentId`, pi-style), with an active-leaf pointer. Everything else — the model's context, the UI timeline, approval state, presence, billing/audit — is a **projection** of the ledger. This is the design move that makes multiplayer, branching, replay, and cross-process durability fall out of one mechanism instead of five bolted-on ones (without it, a system accumulates an in-process subscriber list, a buffered-events store, a pending-approval snapshot, a queued-messages array and client polling, each patching the absence of exactly this).

### 4.1 Event shape

```ts
interface LedgerEvent {
  id: string;              // ulid — total order within session
  parentId: string | null; // tree; branching = new child of an older node
  sessionId: string;
  author: Principal;       // REQUIRED on every event — see §5
  ts: string;              // server-assigned
  kind: EventKind;
  payload: unknown;        // schema per kind
}

type EventKind =
  | "message.user" | "message.agent" | "message.system"
  | "tool.call" | "tool.result"
  | "approval.requested" | "approval.resolved" | "grant.created" | "grant.revoked"
  | "workspace.attached" | "workspace.detached" | "workspace.snapshot"
  | "memory.injected" | "memory.saved" | "memory.retrieval_failed"
  | "presence.joined" | "presence.left" | "draft.updated"
  | "session.forked" | "session.compacted" | "config.changed"
  | "ext.*";               // extension-defined, persisted, optionally context-visible
```

Rules:

- **`author` is never optional and never overwritten.** The requester-identity-discard bug class (the requester replaced by the session owner when a run starts) is unrepresentable: execution identity is separate data on the tool event (§6.3), never a mutation of authorship.
- Events are immutable. Corrections are new events.
- Approvals are events, so they are durable by construction: an `approval.requested` with no matching `approval.resolved` *is* the pending state, visible to any process, resolvable days later from another device — the LangGraph interrupt/resume insight without a graph framework.
- `memory.retrieval_failed` exists because silent memory failure is common and invisible unless something records it. Failures are ledger events that clients render; "no memory" and "memory system down" are never the same observation.

### 4.2 Projections

- **Context projection** → the message array sent to the model: walk root→active leaf, render messages with attribution (§5.4), fold in memory blocks (§8), apply compaction summaries. Deterministic given (leaf, config): re-derivable on any process — no session state lives in process memory.
- **Timeline projection** → what clients render, streamed over WebSocket from any event cursor (reconnect = "give me everything after event X").
- **Audit projection** → who did what, with whose authority: `author` × `executedAs` × capability grants, for free.

### 4.3 Branching & compaction

- `/fork` any event → new leaf; pi's abandoned-branch summarization on leaving a branch.
- Compaction inserts a `session.compacted` event carrying the summary + cut point; the context projection respects it. Compaction is **memory-aware**: the identity card and org-policy block are re-emitted after the summary, never summarized away (pinned memory must never be compacted away, leaving only prose that asks the model to remember it).

### 4.4 Storage

SQLite (`~/.secondaxis/harness.db`): `events` (append-only), `sessions`, `principals`, `grants`, `memories` (+ vector index via sqlite-vec), `workspaces`. JSONL export/import per session for portability and gist-style sharing. Hosted deployments swap SQLite for Postgres behind the same store interface; the ledger schema does not change.

---

## 5. Principals, identity, multiplayer

### 5.1 Principals

```ts
type Principal =
  | { kind: "user"; id: string; name: string }
  | { kind: "agent"; id: string; onBehalfOf?: string }   // subagents carry lineage
  | { kind: "system"; id: string };                       // hooks, schedulers, CI
```

Every API connection is bound to exactly one principal at handshake. There is no anonymous write path.

### 5.2 Local-first multiplayer

`secondaxis` starts server + TUI for the solo case. `secondaxis serve` runs headless. Multiplayer requires **no cloud**:

1. Host runs `secondaxis serve` (or is already in a TUI session and runs `/invite`).
2. The server mints a **join token** — a signed, expiring URL (`http://<lan-ip-or-tunnel>:7433/join/<token>`) carrying session scope + a default role. Printed as URL + QR.
3. Teammate opens it in the web client or `secondaxis join <url>` in a TUI. First join prompts for a display name; the server mints them a durable local principal (keypair stored client-side, so rejoining is the same identity).
4. Presence, drafts, and the live timeline flow over the WebSocket to all participants.

Identity tiers, one interface:

| Tier | Mechanism | Use |
|---|---|---|
| Local | join tokens + client keypairs | laptop / LAN / tunnel |
| Team | OIDC (any provider) | self-hosted shared server |
| Embedded | host-app-asserted principals via SDK | products embedding the harness (e.g. a product with its own sign-in) |

The permission and memory systems see only `Principal` — they cannot tell the tiers apart. This is what makes "multiplayer on the local server" and "multiplayer in a hosted product" the same code path.

### 5.3 Roles in a session

Per-session roles, granted by the owner (or host-app): `owner`, `driver` (chat + steer + approve-what-they-own), `viewer` (read + comment; cannot chat, cannot approve, cannot stop). The approve and stop routes check the role, never read access alone: a viewer who could approve or kill the owner's runs would hold the owner's authority.

### 5.4 What the model sees

Attribution is rendered into the context projection:

```xml
<participants>
  alice (owner) — capabilities: github:acme/*, jira, aws-staging
  bob (driver) — capabilities: github:acme/web (read)
</participants>
```

and each user message is tagged `[alice]:` / `[bob]:`. The system prompt instructs the agent to track who asked for what, to address people by name, and — critically — that acting on B's request with A's authority requires A's approval, which the harness enforces anyway (§6). The agent being *aware* of the rule makes it cooperative ("bob, this needs alice's Jira access — alice, approve?") instead of surprised by denials.

### 5.5 Concurrency: one agent, many voices

One model stream per session (single-writer), but arbitration is explicit and fair:

- Messages arriving mid-run become **steering** (delivered at the next tool boundary) or **queued** (next turn) — sender chooses, pi-style.
- The queue is in the ledger (not process memory), attributed, and editable by its author.
- Parallelism comes from **forking** (any driver forks a branch with its own agent stream — cheap, because branches share the tree) and **subagents**, not from racing writers on one context.

### 5.6 Parallel streams: fork, work, merge back

The fork above is a shipped surface, not an aspiration. Any driver starts a **parallel stream** (`POST /session/:id/branch {task}`, `/branch <task>` in attach):

- **Ledger mechanics.** A `branch.started` event lands on the main line; a `LedgerCursor` pins the stream's leaf at that event. Stream turns append onto the cursor's own line, tagged with a `streamId`, and **never move the session's active leaf**. Single-writer holds *per stream*: main and every stream answer concurrently; within one stream, turns queue with honest positions.
- **Workspace isolation.** When the session workspace is a git repo, the server (via the CLI's `createStreamWorkspace`) gives the stream its own **git worktree** on branch `sa/<streamId>`. Bob's stream edits files without touching Alice's checkout.
- **Merge — the agent drives it.** Every stream loop carries a `merge_stream` tool and a standing brief: finish the task, confirm with the user, then call the tool with *your own summary* of the work. So the flow is conversational — "done, want me to merge?" / "yes" — nobody types a command. On success the work is committed and `git merge`d into the main workspace and a `branch.merged` event lands on the main line with the agent's summary plus the honest git result. On **conflict** the tool returns the git output to the agent and the stream stays alive: the agent fixes the conflicts in its worktree and calls the tool again (the failed attempt stays on the main line as honest history). `POST .../stream/:sid/merge` (`/merge` in attach) remains as the manual override — summary from a `summarizeStream` hook or the stream's final agent message, and refused with 409 while the stream is mid-turn.
- **Awareness without noise.** The context projection renders `branch.started`/`branch.merged` as system lines — `[bob started a parallel stream: refactor auth]`, `[bob's parallel stream merged. Summary: …]` — so the main conversation's model knows who is doing what and what landed, while the stream's transcript never enters the main context (and vice versa: the stream inherits history up to the fork, nothing after).

---

## 6. Capabilities and permissions

### 6.1 Model

A **capability** is a named authority with an owner: `github:acme/api#push`, `jira:PROJ#write`, `bash:workspace`, `fs:workspace#write`, `memory:org#write`, `secret:STRIPE_KEY`. Integrations, credentials, and scopes register capabilities with the broker; extensions can define their own.

Three invariants:

1. **Capabilities are owned by principals, never by sessions.** Sharing a session shares the *transcript and the agent*, not anyone's authority.
2. **Every tool call declares (or is resolved to) the capabilities it exercises.** Tools declare requirements statically where possible (`jira.createIssue → jira:*#write`); pattern rules cover dynamic ones (`bash` commands matched post-parse, opencode-style).
3. **Execution identity is explicit.** A tool event records `{author: bob, executedAs: alice, authorizedBy: approval-evt-123}` — the confused-deputy chain is in the ledger, auditable forever.

### 6.2 Policy

opencode's proven three-state pattern language, extended with an owner dimension:

```jsonc
// .secondaxis/policy.jsonc — project level; ~/.secondaxis/policy.jsonc — user level
{
  "bash":  { "*": "ask", "git status*": "allow", "rm -rf*": "deny" },
  "edit":  { "*": "allow", ".env": "deny" },
  "jira:*#write":   { "owner": "ask", "others": "route-to-owner" },
  "memory:org#write": { "*": "review" }   // org memory writes queue for review, §8.6
}
```

`allow` / `ask` / `deny` as usual — plus `route-to-owner`, the multiplayer primitive.

### 6.3 The approval flow (the person-A/person-B case)

```mermaid
sequenceDiagram
    participant B as bob (driver)
    participant AG as agent
    participant BR as capability broker
    participant A as alice (owner)

    B->>AG: "create the Jira ticket for this bug"
    AG->>BR: jira.createIssue (author: bob)
    BR->>BR: needs jira:PROJ#write — owned by alice, bob lacks it
    BR->>A: approval.requested event → alice's clients (toast / TUI / push)
    Note over AG: agent continues other work<br/>or parks this call — non-blocking
    A->>BR: approve (once | this session | standing grant)
    BR->>AG: tool proceeds — executedAs: alice, authorizedBy: alice
    AG->>B: "done — ticket PROJ-142 (created with alice's Jira access)"
```

Properties, each closing a known failure class:

- **Routed to the owner, not the room.** Only the capability owner (or a principal holding a delegation grant) can resolve. A viewer approving the owner's tool calls is structurally impossible here.
- **Durable and asynchronous.** The request is a ledger event; alice can approve from her phone an hour later; the agent's turn is checkpointed at the tool boundary (LangGraph interrupt semantics: pre-approval work must be idempotent, resume value = the approval).
- **Non-blocking.** The agent may park the gated call and continue; parked calls surface in the timeline as pending chips.
- **Grants are events** (`grant.created {capability, grantee, scope: once|session|standing, expiry}`) — so "always allow" survives restarts and process moves (an always-allow kept in process memory silently resets), and standing delegation ("bob may use my Jira in this project for 30 days") is the same mechanism, revocable and audited.

### 6.4 Honesty clause

Policy checks run in the harness process; a hostile-input agent with `bash` + network in an unisolated workspace can exfiltrate regardless (pi is right about this). Permissions here are for **coordination and consent between trusted collaborators** — who approves what, with whose authority. *Containment* is the workspace boundary (§7, §13). The docs will say this in bold rather than implying the prompt is a sandbox.

---

## 7. Execution planes: conductor and workspaces

### 7.1 Tool taxonomy

Every tool is classed:

- **`pure`** — no execution environment: answering, memory search/save, web fetch, SaaS/API calls (Jira, Notion, GitHub API), artifact rendering. Runs in the server process.
- **`grounded`** — needs a filesystem/exec: `read`, `write`, `edit`, `bash`, `grep`, `find`, `ls`. Requires a workspace lease.

The core grounded set is pi's (4 + 3 read-only helpers, ~minimal prompt). A turn using only pure tools never touches a workspace — this is G1. A harness that conflates "agent" with "sandbox" pays a multi-second cold start on *every* session; here a chat turn's critical path is: ledger append → context projection → model stream. Target: **< 300ms to model-request on a warm process; zero workspace cost until first grounded call.**

### 7.2 Workspace interface

```ts
interface Workspace {
  id: string;
  kind: "local" | "container" | "remote";
  exec(cmd, opts): AsyncStream<ExecEvent>;
  fs: { read, write, edit, glob, grep };     // may be exec-backed
  snapshot(): Promise<SnapshotRef>;          // for detach/reattach + undo
  restore(ref): Promise<void>;
  ttl: LeasePolicy;                          // idle-detach, max-lifetime
}
```

| Kind | Backing | Default for | Notes |
|---|---|---|---|
| `local` | host process, cwd | `secondaxis` on a dev machine | zero latency; trust = the user's own machine, like pi |
| `container` | Docker/Podman, repo mount | shared/serve mode, untrusted tasks | the recommended isolation boundary |
| `remote` | pluggable driver: hosted microVM, Firecracker, SSH host | hosted products, heavy jobs | driver API is public; a hosted product plugs its sandbox pool in here |

**Attach policy** per session: `eager` (attach at session start — CI/product mode that knows it will exec), `lazy` (default: first grounded call attaches; UI shows "attaching workspace…" on that tool chip, not on session open), `none` (pure-only sessions — advisory/chat mode, grounded tools not offered to the model at all, saving their tokens too).

**Lease lifecycle:** acquire (pool-aware for remote drivers) → bind to session → idle timer → `workspace.snapshot` + detach → transparent reattach-with-restore on next grounded call. Sessions are never "dead" because a sandbox expired — the ledger doesn't care.

### 7.3 Escalation: a full harness *inside* the workspace

For long autonomous jobs, the conductor can delegate to an inner harness running inside the workspace — `secondaxis run -p` (headless self), Claude Code, or pi — exposed as a `delegate` tool streaming its transcript back as nested ledger events. This is the user's "that harness can be pi, claude code, or even just a terminal" requirement: the outer loop stays the cheap, identity-aware, memory-aware conductor; heavyweight inner loops are a tool it wields, attributed and permission-checked like any other.

### 7.4 Latency budget (G1 scorecard)

| Stage | Budget | How |
|---|---|---|
| CLI/process start | < 80ms | Bun compiled binary, no MCP handshakes at boot |
| Session open → ready | < 50ms | ledger read + projection; no workspace, no network |
| First token (pure turn) | provider RTT + < 100ms overhead | system prompt < 1k tokens, prompt-cached; memory identity card pre-compiled per user (§8.4) |
| First grounded call (lazy attach) | local: ~0 · container: 1–3s · remote: pool-dependent | paid once, at the moment of need, visibly |
| MCP servers | 0 on startup | MCP supported but lazily connected + tool-schemas loaded on demand (§11.4) |

---

## 8. The memory fabric

Designed against the failure modes of a production memory system we studied. Three root causes: memory was **outside the loop** (one injection at prompt-submit, invisible to subagents, erased by compaction), **silently failing** (errors swallowed and payloads truncated without notice), and **hostile to engineering content** (extraction prompts rejected the facts a coding agent needs).

### 8.0 Memory is a layer-0 primitive, not a service

Memory run as a *cloud service* (a hosted vector database, remote embeddings, an HTTP endpoint the sandbox calls through a hook, separately deployed workers) turns every network hop into a silent-failure site, and none of it works offline. This harness inverts that: **the harness has exactly two core primitives — the session ledger (§4) and the memory store — and both are embedded, local-first, and owned by the same process.** Everything else (tools, workspaces, clients, sync) is built on top of them.

Concretely:

- **Embedded engine.** The memory store is in the binary: SQLite + sqlite-vec for storage and vector search, a bundled local embedding model (small ONNX/GGUF, ~30–80MB, e.g. a bge/nomic-class encoder) and a local cross-encoder reranker. Zero network calls on the read path. Cloud embedders (Cohere/Bedrock/OpenAI) are pluggable *upgrades* behind the same interface — switching embedders triggers a background re-index, never a flag-day migration.
- **Background reflection is in-process.** The triage → reconciliation pipeline (§8.5) runs as an idle-time daemon inside the server: when a session goes quiet, the reflection worker walks its ledger and reconciles memories — on your laptop, with no external scheduler or queue. `small_model` triage can run against a local model when configured; reconciliation uses whatever provider the session used. A harness that is off learns nothing; a harness that is on learns continuously — there is no separately deployed worker that can quietly stop running.
- **Memory is in the extension contract.** Tools, middleware, and extensions get `ctx.memory` (search/save/link, namespace-scoped to the acting principal) the same way they get `ctx.fs` — it is part of the substrate, not an integration. The CLI exposes it directly (`secondaxis memory search|save|why`, where `why` shows what was injected into the current session and from which namespace — inspectability is how trust in memory is built).
- **The ledger feeds the store by construction.** Reflection reads attributed ledger events, so per-author namespacing is automatic (§8.5) and provenance is free: every memory's `ref` points at the ledger events it came from — `secondaxis memory why` can jump to the exact conversation.
- **Cloud is a sync target, not the home.** The local store is the source of truth for personal namespaces. Org namespaces replicate between servers (laptop ↔ team server ↔ hosted product) via an append-log sync of the memory chain events — chains and supersedes make merge semantics tractable (latest-in-chain wins; conflicts surface as two live chain heads for review, never silent overwrites). A hosted deployment (e.g. a product embedding the harness) can run Postgres/pgvector behind the same store interface, but nothing in the harness *requires* anything beyond the binary.

This is the same relationship pi has to sessions (a local JSONL file you own) applied to memory: **your memory is a file on your disk** — portable, inspectable, exportable — and multiplayer/org features are sync layered above it.

### 8.1 Namespaces

Memory records live in hierarchical namespaces (LangGraph-store style tuples):

```
(org, team?, user, project?)     // personal:    ("acme", null, "alice", "harness-repo")
                                 // org-shared:  ("acme", "platform", null, null)
```

Retrieval unions the viewer's reachable namespaces; org privacy (redaction vs. full text) is enforced **inside retrieval**, not at the UI (redacting only the list view "leaves the text one question to the assistant away"). `project` scoping is the new axis a coding harness needs: repo-level facts ("tests need `PYTHONPATH=/app`", "line length 120") retrieved only in that repo's sessions.

### 8.2 Record model: a production schema, adopted as the primitive

**Decision record.** The question "copy opencode's memory architecture or the production system's?" has a one-line answer: opencode has none — no memory layer exists in its core (its memory megathread is among its most-demanded open issues, serviced today by third-party plugins). The production agent system we studied runs a record model whose **subject-based taxonomy is the standout piece**: two orthogonal axes, where `memory_type` says what *kind of statement* a record is and `subject` says what it is *about*, with retrieval doing faceted drill-down over subjects instead of hard filtering (drill-down beats hard filters: first search unfiltered, result footer shows the subject breakdown, agent narrows on the facet). We adopt that record model wholesale as the layer-0 schema — for **both personal and org scope, one record shape** distinguished only by namespace:

```ts
interface MemoryRecord {
  id: string;
  content: string;
  memoryType: "identity" | "preference" | "decision" | "fact" | "context"
            | "reference" | "runbook" | "convention";   // + runbook/convention: the engineering additions
  subject: string;          // what it's ABOUT — deployment-extensible taxonomy, see below
  namespace: Namespace;     // (org, team?, user?, project?) — personal vs org is JUST this field
  alwaysInject: boolean;    // auto-true for personal identity/preference; never auto for org
  embedding: Float32Array;
  validFrom: string; validUntil: string | null;         // expiry doubles as soft-delete
  supersedes: string | null; supersededBy: string | null;
  chain: string | null;     // decision-timeline grouping; one active head per chain
  provenance: { kind: string; tool: string; ref: string; label?: string; occurredAt: string }; // MANDATORY
  author: Principal;        // who it was learned from — set even on org rows
  sessionId?: string;       // + provenance.ref points into the ledger (§8.0)
}
```

The **subject taxonomy is configuration, not code**: The harness ships a developer-native default (`architecture | build-tooling | testing | deployment | dependencies | conventions | product | customer | team | process | general`), and an embedding deployment supplies its own (a product-management workspace might use `product | roadmap | customer | sales | team | general`). Subjects drive the facet footer in `memory.search`, the retrieval-scoring facet boost, and reflection-time classification. Server-side re-validation of type/subject enums on every write is kept (Bedrock-style providers don't enforce tool schemas; that lesson stands).

The write chokepoint enforces, in one place: mandatory provenance; `supersedes`/`chain` maintenance (one active row per chain); `valid_until` minimum shelf-life clamp; **typed-value diff before similarity dedup** (regex on dates/numbers/money/counts forces the supersede path when cosine says "duplicate" — the only mechanism that catches "same sentence, new number"; such mutations score as near-duplicates by cosine, so naive dedup silently discards them); two-pass dedup (strongly-consistent recent-window scan + vector index) to survive index lag; org-write invariants (org needs a team namespace; sensitive-source classes like email can be barred from org scope categorically). Dedup statuses (`saved | chained | exact_duplicate | similar_found | update_required`) are returned to the model so it can react, and `memory.link` can chain two existing records without minting a third.

**Engineering memory is a design target, not an exclusion.** Extraction and reflection prompts must never reject "troubleshooting steps" or "task instructions"; a debugging session that discovered the flaky-test workaround is exactly what should persist — as a `runbook`/`convention` record under the project namespace.

### 8.3 Read path — memory in the loop, three layers

1. **Identity card (system prompt).** A compiled, cached, small (< 600 tokens) per-principal block: who they are, standing preferences, active conventions for this project, org policy lines. Recompiled on memory change, not per turn — so it can live in the *system prompt* and enjoy prompt caching. In multiplayer, one card per participant, trimmed to preferences relevant to collaboration. This alone fixes "the agent ignores my preferences": preferences stop being turn-N transcript attachments and become standing instructions.
2. **Task retrieval (per turn + mid-turn).** On each user message: query = message + active file paths + repo id (not the raw prompt tail alone — fixing the query-construction gap), vector + keyword + recency scoring, rerank stage from day one (relevant and noise memories overlap in cosine score, and a reranker is what separates them), k small, budget explicit. Injected as a context block **and re-anchored**: a `before_model` middleware re-injects the current block after compaction and every N tool calls in long agentic turns, and **subagents inherit a memory slice in their spawn prompt** (the "one injection per hour of work" failure).
3. **Agent-driven tools.** `memory.search` (faceted drill-down: unfiltered first, subject facets in the result footer — the pattern that beat hard filtering), `memory.save`, `memory.link`, plus a **plan-gate**: the system prompt's planning contract requires a `memory.search` before non-trivial multi-step work, and the verify-before-exit checklist (deepagents' measured +13.7 Terminal-Bench pattern) includes "did anything durable get learned? save it."

### 8.3a Style preferences: card + correction, not code checks (decision record)

We built and measured the alternative — deterministic content validators on
chat answers and tool writes, a preference→rule mapper, and an optional
LLM-judged semantic tier — then removed it. The experiments that decided it:

- Identity-card-only adherence measured ~92% across adversarial tasks and
  24-turn sessions, with zero decay by depth (the card is re-sent in the
  system prompt every turn) and one in-chat correction locking in the rest
  of a session.
- Content checkers manufactured false positives out of normal reality:
  quoted text (a pasted customer quote containing an em dash), data
  payloads, code, other people's words flowing through the agent. In a
  product, a false block or a silently rewritten quotation costs far more
  trust than a missed dash that the user corrects in two seconds.
- Every checker sprouted judgment calls (applicability recusals, order
  variants, scoping) — the ugliness compounds with each rule.

So: preferences live in memory, ride the identity card verbatim, are
corrected conversationally, and reflection strengthens their wording from
repeated complaints. Enforcement machinery is reserved for what it is
actually right for — capabilities, approvals, and tool gating (§6, §9),
where decisions are about authority, not prose style, and false positives
are impossible by construction (the worst case is a question). A possible
future exception, admin-scoped and opt-in: a literal banned-phrase list on
irreversible external sends.

### 8.4 No silent failures

Retrieval failure emits `memory.retrieval_failed` into the ledger and a visible chip in the timeline. There is no code path that converts an exception into an empty memory block. Injection is server-side context assembly (we own the loop — no hook-payload size limit can truncate memory, because there is no hook boundary between memory and model).

### 8.5 Write path

- **In-loop:** agent saves via chokepoint with dedup statuses (`saved | chained | duplicate | similar_found`) surfaced to the model.
- **Background reflection:** the in-process idle-time daemon (§8.0) — `small_model` triage gate → stronger-model reconciliation (add/edit/supersede/expire) — the two-stage pipeline kept, but running on session ledgers (which carry per-author attribution natively, eliminating the transcript cross-contamination class: B's messages can never mint memories in A's namespace, because authorship is on every event).
- Acquisition must be deterministic-ish: reconciliation prompts + forced tool choice + eval fixtures in-repo (different saves from identical input is a testable regression, so we test it).

### 8.6 Org memory

- Org writes are `review`-classed by policy: agent proposes, owner/reviewers approve via the standard approval router (§6.3) — memory becomes just another capability-gated resource instead of a parallel bespoke approval path.
- Privacy default: existence visible, content redacted, until the team flips visibility; enforced in retrieval (§8.1).
- Personal-over-org precedence for preferences; org-over-personal for policy/facts; conflicts surfaced to the model with both provenance lines rather than silently resolved.

---

## 9. Agent core and context engineering

- **System prompt < 1k tokens** (pi's evidence: frontier models are RL-trained on the task shape; the identity card rides in the same cached block). Project instructions from `AGENTS.md` hierarchically; full prompt replaceable per-project.
- **Planning = the no-op todo tool** (context engineering, not orchestration), opt-in per session mode.
- **Subagents-as-tool** with fresh context + one-report-back (context isolation), inheriting: principal lineage (`onBehalfOf`), the capability broker (a subagent can trigger owner-routed approvals), and a memory slice. Off by default in quick mode.
- **Compaction**: cut only at message boundaries, keep-recent budget, split-turn double summaries (pi's algorithm), memory re-anchor after summary (§4.3), large tool outputs offloaded to workspace files with paths in context (deepagents' offload pattern) — with an explicit truncation notice in-band, never silent.
- **Middleware** is the extension spine (LangChain's six-hook taxonomy, proven equivalent to Claude Code's hooks): `before_agent`, `before_model`, `wrap_model_call`, `wrap_tool_call`, `after_model`, `after_agent`. Built-ins shipped as middleware so they're replaceable: memory re-anchor, loop detection, verify-before-exit checklist, doom-loop guard, model fallback. The harness *is* model + tools + middleware stack + prompt.
- **Modes** (fast/deep) change model, effort, and turn budget only — tool surface and prompt stay constant (this keeps behavior predictable).
- **`small_model`** designated for grunt work: titles, summaries, triage, compaction.

---

## 10. The fleet: from one subagent to thousands

Claude Code's Task/Workflow fan-outs and opencode's child sessions prove the demand: real product workloads (audits, migrations, radar-style scheduled agents, per-ticket workers) need **many agents, cheaply, with control**. In this harness it is not a separate system — it is the ledger, capabilities, and workspaces composed:

### 10.1 Child sessions are the unit

A spawned agent **is a session**: a child ledger with `parentSessionId` + a `spawn` event in the parent carrying lineage (`author: {kind: "agent", onBehalfOf: alice}`). Everything sessions already have, fleets get free: attribution, approvals (a child hitting a gated capability routes to the owner like anyone else), streaming, forking, replay, audit. The parent holds a **spawn handle**; the child's final report lands as a `tool.result` in the parent; the full child transcript is one hop away, never inlined into the parent's context (context isolation, deepagents-style).

### 10.2 The scheduler

A single in-server scheduler owns all agent execution — interactive turns and fleet spawns alike:

- **Concurrency classes**: model-bound (provider rate/TPM caps, per-provider pools), workspace-bound (container/remote pool sizes), pure (bounded only by CPU). A thousand queued agents with a concurrency of 32 is a normal, healthy state — queue depth and slot occupancy are observable (`secondaxis fleet status`, and as ledger events for the UI).
- **Budgets are first-class**: every spawn carries `{maxTokens?, maxCost?, maxWallClock?, maxDepth}` inherited-and-divisible from the parent (a child can subdivide its budget across its own children but never exceed it). Exhaustion is a clean terminal event, not a hung agent. Depth caps kill runaway recursion; a fleet-wide kill switch (`fleet.abort`) cancels a whole lineage tree via abort propagation.
- **Fairness**: interactive sessions preempt fleet work at model-slot granularity — a human waiting on a turn never sits behind 400 batch agents.

### 10.3 Orchestration: deterministic scripts over model improvisation

Two spawn surfaces, deliberately distinct:

- **`task` tool** (model-driven): the agent spawns a subagent when it decides to — the deepagents pattern, right for exploration and delegation-in-passing.
- **Workflow scripts** (deterministic): fan-out/pipeline/loop control flow written as plain code (the Claude Code Workflow lesson: loops, conditionals, and barriers belong in a script, not in a model's judgment), executed by the scheduler:

```ts
// .secondaxis/workflows/review.ts
export default workflow(async ({ spawn, pipeline, args }) => {
  const findings = await pipeline(args.files, 
    (f) => spawn(`Review ${f} for prod-breaking risk`, { schema: FINDINGS }),
    (r) => spawn(`Adversarially verify: ${r.summary}`, { schema: VERDICT }));
  return findings.filter(v => v.confirmed);
});
```

Workflow runs are resumable: the spawn sequence is journaled in the ledger, so re-running a fixed script replays completed spawns from cache and executes only what changed — thousand-agent runs survive crashes, edits, and laptop lids.

### 10.4 Workspace strategies for parallel agents

Spawn-time choice, because filesystem contention is the real constraint at scale: `share` (read-only siblings on the parent's workspace — audits, research), `worktree` (git worktree per agent on a shared clone — parallel mutations, cheap), `clone` (full container/remote workspace per agent — untrusted or heavyweight), `none` (pure agents — the cheapest fleet, and with the pure/grounded split thousands of pure agents cost only tokens). Remote drivers (hosted sandbox pools) plug in here for hosted scale; the scheduler's workspace-bound class is what keeps a 5,000-agent fan-out from demanding 5,000 sandboxes at once.

### 10.5 Radar-class scheduled agents

Cron/event triggers are just spawns with a `system` principal and a standing capability grant reviewed at creation time. Scheduled fleets inherit everything above — budgets, audit, approval routing (an unattended agent hitting an ungated-for-it capability parks the call and notifies the owner rather than failing).

## 11. Extension surface

All file-based, discoverable from `~/.secondaxis/` (global) and `.secondaxis/` (project, trust-gated like pi's `trust.json`), plus npm/git packages.

1. **Extensions** — TS modules, jiti-loaded, no build step: `registerTool` (schema, streaming, custom render), `registerCommand`, middleware hooks, ledger event subscriptions, `registerCapability` + `registerWorkspaceDriver` (the two registration points opencode and pi don't have).
2. **Skills** — `SKILL.md`, agent-skills-standard-compatible, progressive disclosure (name+description in prompt, body read on demand).
3. **Prompt templates** — markdown `/commands` with `$1`/`$@` substitution.
4. **MCP** — supported, off the hot path: servers connect lazily on first relevant use; tool schemas load on demand via a search-then-load step rather than dumping every schema into context at boot (pi's measurements: popular MCP servers cost 13–18k tokens before work starts). For heavy vendor surfaces we document the CLI-tool-plus-README alternative as the preferred pattern.

---

## 12. Server, API, clients

- **API:** HTTP (OpenAPI-published) + WebSocket. Core routes: sessions CRUD/fork, `POST /session/:id/message`, event stream from cursor (`WS /session/:id/events?after=<ulid>`), approvals (`GET /approvals/pending`, `POST /approvals/:id/resolve` — authz: capability owner only), grants, memory CRUD/search, workspace status, join-token mint/redeem, presence.
- **Send identity:** `POST /session/:id/message` and `/images` (and the stream routes) take an optional `requestKey` (1–128 of `A-Za-z0-9_-`, otherwise 400 `invalid`). It is scoped to session, verified principal and stream. A repeat with the same body within 10 minutes, among the last 256 keys per session, replays the original ack without a second turn. The same key with a different body is 409 `request_key_conflict`. After the input is dropped, the key is 409 `request_dropped` with the reason, whatever the body. Acks echo the key, and plain-session queued, accepted and keyed-steer acks (including replays) add `pickup: "keyed"`, the capability that message.user, message.dropped and the listing are keyed for that caller. Agent-inbox acks carry it once the inbox implements `agents.keyedInputs`; Factory agent inboxes (Roles) do. The `message.user` it becomes carries a top-level `requestKey`. A keyed input that leaves the queue without running appends `message.dropped {requestKey, streamId, reason: stopped|reset|removed|failed}`, addressed to its author only through the event's `audience`. `stopped` has one meaning: the input will never run because a stop ended it before it was consumed. That covers (a) a keyed steer that the turn it was steered into never consumed, because /stop or an abort ended that turn, and (b) a plain session's in-memory queue discarded at host shutdown. Queued input that was not steered survives /stop. Durable agent-inbox jobs survive shutdown and are never dropped as `stopped`. `GET /session/:id/queue?stream=` lists the caller's own keyed queued inputs, and `DELETE /session/:id/queue/:requestKey` removes one (404 `not_queued` otherwise). Records are held in memory, so a host restart forgets them. A keyed CLI steer (`steer: true`) is stamped when the running turn consumes it, and dropped (`stopped`, or `failed`) if the turn ends first. Agent inboxes join through `agents.keyedInputs` (find, list, remove) and the `send` argument of `ownerMessage`. The inbox persists the key and body digest on its durable job. It delivers through `submit(..., { requestKey })` or `steerInput()`, and reports a job that will never run through `inputDropped()`. While such a job is pending, a retry after a host restart finds it and never creates a second one. A key delivered after a restart is learned at pickup, so a retry replays a started ack. Only then do agent acks carry `pickup: "keyed"`.
- **SDK** generated from the OpenAPI spec (opencode's proven flow); `createHarness()` spawn-and-attach and `connectHarness(url)` attach-only.
- **Clients:** TUI (differential rendering, scrollback-preserving; join/approve/presence first-class — an approval addressed to you is a modal chip wherever you are), web client (served by the binary at `/`, the join-link landing), headless (`-p` one-shot, `--mode json` JSONL, `--mode rpc` stdio for embedding).
- **Notifications:** pluggable notifier (desktop, push, webhook, Slack) keyed on `approval.requested` addressed to you — approvals only work asynchronously if owners actually hear about them.

---

## 13. Security model (stated honestly)

| Boundary | Is | Is not |
|---|---|---|
| Policy engine (§6) | consent + coordination between collaborators; audit | containment of a prompt-injected agent |
| Workspace `local` | the user's own machine, their own risk (pi posture) | multi-tenant safe |
| Workspace `container`/`remote` | the actual isolation boundary; required in `serve` mode with guests | — |
| Join tokens / OIDC | authn for the ledger + capability broker | authz for the host filesystem (that's workspace choice) |
| Project trust | gate on loading `.secondaxis/` extensions from a cloned repo | a sandbox |

Rule enforced in code, not docs: **`secondaxis serve` with non-owner principals refuses `local` workspaces unless `--allow-local-workspace-i-understand` is set.** Guests co-driving an agent on your raw filesystem is the one obviously-sharp edge; make it opt-in.

Secrets: capabilities wrap credentials; raw values live in the OS keychain or an age-encrypted store, are injected into workspaces per-exec (never written to the ledger), and every use is a ledger event.

---

## 14. Open questions

1. **CRDT layer for shared drafts/plan docs** — the ledger handles the timeline; collaborative *editing* of a plan artifact may want Yjs on top. Defer until artifacts land (M4).
2. **Cross-server session portability** — JSONL export exists; live migration between a laptop server and a hosted server is unscoped.
3. **Rerank model choice for OSS default** — needs a local-capable option (embedded cross-encoder) with a hosted upgrade path; benchmark in M3.
4. **Billing hooks** — usage events are derivable from the ledger; whether metering belongs in core or an extension is open (lean: extension).
5. **Windows** — workspace `local` and container drivers need explicit Windows CI from M1, not a port later.

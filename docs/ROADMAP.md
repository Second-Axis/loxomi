# Roadmap

Milestones are cumulative; each ships something usable and each has a named proof ("demo that must work"). Multiplayer and memory land *early* — they are the identity of the project, not v2 features. Latency (G1) is a standing budget from M0, enforced in CI.

## M0 — The loop and the ledger (weeks 1–3)

Single-user, single binary, already fast.

- Bun workspace: `core` (ledger, projections, agent loop), `providers`, `cli`.
- SQLite event ledger (id/parentId tree), context + timeline projections, JSONL export.
- **Memory store primitive** (the second core primitive, embedded from day one): sqlite-vec store, bundled local embedding model, write chokepoint (provenance, chains, typed-value diff, two-pass dedup), `memory.search/save` tools wired into the loop, `secondaxis memory` CLI. Read-path layers and reflection come in M3; the substrate exists now so nothing is ever built around its absence.
- Agent loop: <1k-token prompt, pure/grounded tool split, core tools (`read/write/edit/bash/grep/find/ls` + `memory.*`), streaming, steering vs queued messages.
- Workspace interface with `local` driver; **lazy attach** wired from day one.
- Providers: Anthropic + Bedrock + one OpenAI-compatible; `small_model` slot; prompt caching.
- Minimal TUI (differential rendering, scrollback-preserving).
- **Proof:** `secondaxis` answers a pure question with zero workspace activity and sub-second first token; first `bash` call visibly attaches the workspace; `/fork` works.
- **CI gates:** startup < 80ms; pure-turn overhead < 100ms; ledger property tests (projection determinism, replay).

## M1 — The server and the second person (weeks 4–7)

- HTTP + WebSocket API (OpenAPI-published), event stream from cursor, generated SDK.
- Principals: keypair identities, join tokens (`/invite` → URL + QR), roles (owner/driver/viewer).
- Web client served from the binary (join-link landing, timeline, chat, presence).
- Multi-voice arbitration: attributed messages in context (`[alice]: …`, participant roster), steering/queue per author.
- `secondaxis serve`; guest + `local` workspace refusal guard.
- **Proof:** two laptops, one LAN: B joins A's session via QR, both chat, the model addresses each by name, timeline/presence live on both screens.

## M2 — Capabilities and owner-routed approvals (weeks 8–11)

- Capability broker: registration, ownership, policy files (`allow/ask/deny/route-to-owner`), pattern matching (bash post-parse).
- Approvals as ledger events: pending surfaces, owner-only resolution, once/session/standing grants, revocation, notifier plumbing (desktop + webhook).
- `executedAs`/`authorizedBy` on tool events; audit projection.
- Secrets: keychain/age store, per-exec injection.
- First integration capabilities (GitHub API, generic OAuth'd HTTP tool) to make the demo real.
- **Proof:** the person-A/person-B flow — B asks for a change requiring A's GitHub push capability; A gets a notification on another device, approves "this session"; the tool runs as A; the ledger shows the full chain; a viewer's approval attempt is rejected.

## M3 — The memory fabric (weeks 12–16)

Builds on the M0 store primitive; this milestone is the read path, reflection, and org layer.

- Namespaces `(org, team, user, project)` activated across the store; embedded cross-encoder reranker wired into retrieval.
- Read path: compiled identity cards in system prompt; per-turn retrieval (message + file paths + repo id); `before_model` re-anchor middleware; subagent memory slices; `memory.retrieval_failed` events + UI chips; `secondaxis memory why` (inspect what was injected and from where).
- Agent tools: `memory.search` (faceted), `memory.link`; plan-gate + verify-before-exit checklist middleware.
- **In-process background reflection**: idle-time daemon on attributed ledgers, `small_model` triage → reconciliation; eval fixtures for acquisition determinism. No external workers or schedulers.
- Org memory: review-classed writes through the approval router; redaction inside retrieval; org-namespace sync between servers (append-log of chain events, chain-head conflict surfacing).
- **Proof:** tell the harness a preference on Monday solo; on Wednesday, in a *shared* session in a different repo, the agent honors it unprompted — and an org convention saved by A is cited (with provenance) in B's session, while A's private memories never surface to B.
- **Eval:** a memory-adherence suite (does the agent's output actually reflect injected preferences?) run in CI against pinned models.

## M4 — The fleet (weeks 17–20)

- Child sessions as spawn units (lineage, budgets, nested transcripts); `task` tool.
- Scheduler: concurrency classes (model/workspace/pure), budget algebra with inheritance, depth caps, lineage abort, interactive preemption; `secondaxis fleet status`.
- Workflow scripts: deterministic fan-out/pipeline/loop, spawn journaling in the ledger, resume-from-journal.
- Workspace strategies for parallel agents: `share`, `worktree`, `clone`, `none`.
- Scheduled agents (cron/event triggers as system-principal spawns with reviewed standing grants).
- **Proof:** a 1,000-agent audit workflow over a monorepo runs on a laptop with concurrency 32, survives a mid-run kill + resume (only the incomplete tail re-executes), and an interactive session started mid-run gets its first token within one slot release.

## M5 — The ecosystem cut (weeks 21–26)

- Extension host: TS extensions (jiti), skills, prompt templates, packages, project trust gate.
- Middleware API public; built-ins (loop detection, doom-loop, verify-checklist, model fallback) shipped as replaceable middleware.
- MCP lazy-connect + on-demand tool schema loading.
- Workspace drivers: `container` (Docker/Podman) complete; `remote` driver API published with one reference implementation (a hosted microVM or SSH).
- `delegate` tool: inner harness (headless self / Claude Code / pi) inside a workspace, transcript as nested ledger events.
- Embedding surface: `--mode rpc`, host-asserted principals — the path for products to run the harness as their engine.
- Docs site, quickstarts, launch.
- **Proof:** a third-party writes a capability-aware Jira extension in < 100 lines; a hosted product embeds the server with its own auth and gets multiplayer + org memory for free.

## Standing tracks (every milestone)

- **Testing:** the seven-layer suite in [`TESTING.md`](TESTING.md) grows with each milestone — property/authz layers from M0, multiplayer simulation from M1, the full authz matrix + red-team suite from M2, memory fixtures + adherence evals from M3, fleet/scale tests from M4. Every known failure mode lands as a named regression test before its guard ships.
- **Perf CI:** the layer-7 budget gates (startup, pure-turn overhead, ledger append, projection, retrieval) as PR-blocking assertions.
- **Windows:** `local` + `container` drivers in CI from M1.
- **Bench:** Terminal-Bench 2.0 from M1 (harness quality is measurable; regressions are bugs).
- **Dogfooding:** The harness develops itself from M1. From M3 the embedding surface (host-asserted principals, remote workspace driver, subject-taxonomy config) is a first-class deployment target: running it inside a real product is the M3/M4 exit criterion, not an afterthought.

# Research findings

Evidence base for [`DESIGN.md`](DESIGN.md). Three open-source projects were studied in depth (2026-08-05): **opencode**, **pi** and **LangChain/LangGraph/deepagents**. The design also draws on lessons from a production agent system we studied; DESIGN.md states those lessons as design rules.

---

## 1. opencode (anomalyco/opencode, opencode.ai)

TypeScript/Bun, Hono HTTP server, Vercel AI SDK providers, Go TUI. ~193k stars.

**Worth adopting**
- **Headless server + clients-as-peers**: `opencode serve`, TUI/web/IDE/SDK all on one HTTP API; SSE event stream (`/event`); SDK generated from the OpenAPI spec. `opencode attach` — TUI and web co-driving one session — is real and works.
- **Permission language**: `allow | ask | deny`, per-tool pattern maps (`"bash": {"git *": "allow", "rm *": "deny"}`), last-match-wins, per-agent overrides, `once/always/reject` approval UX, permission asks as bus events answerable by remote clients.
- **Plugin surface**: hooks (`tool.execute.before/after`, `permission.asked`, `session.*`), custom tools with Zod schemas, MCP with runtime add + auto-OAuth.
- Storage: SQLite + file blobs + hidden internal git dir per project for undo/revert. Event bus (typed pub/sub) feeding SSE and share sync. `small_model` for cheap secondary tasks.

**Structural gaps (our differentiation)**
- **No multi-user identity** — confirmed by issue [#20067](https://github.com/anomalyco/opencode/issues/20067): a shared `opencode web` server gives every visitor one identity and one credential set; auth is a single Basic-auth password; permissions are never per-user.
- **Share is spectate-only**: public read-only mirror on their Cloudflare infra (Durable Object + R2); no second-user input path, no auth on links.
- **No memory layer at all**: [Memory Megathread #20695](https://github.com/anomalyco/opencode/issues/20695) is among the most-demanded issues; community plugins fill the void.
- Thin enterprise story; third-party projects (QM, opencode-ensemble) positioning on exactly the multi-user gap validate the market.

## 2. pi (badlogic / earendil-works, pi.dev)

The minimalist proof point; engine behind OpenClaw.

- **~300-token system prompt, 4 core tools** (`read/write/edit/bash` + read-only `grep/find/ls`) — competitive on Terminal-Bench 2.0. Scaffolding prose is mostly redundant with frontier models.
- **Session = id/parentId JSONL tree** with active-leaf pointer → resume, `/tree` navigation, `/fork`, `/clone`, and abandoned-branch summarization nearly free. HN: "SOTA for going back to previous turns."
- **Compaction**: cut only at message boundaries, keep-recent budget (default 20k), split-turn double summaries, cumulative file lists that survive repeated compactions.
- **"Primitives, not features"**: no MCP, no subagents, no plan mode, no permission prompts in core — all buildable via a rich extension API (TS modules, jiti-loaded, lifecycle event bus, interceptable tool calls). Skills as progressive-disclosure `SKILL.md`; prompts as markdown slash commands; npm/git packages.
- **Layering**: pi-ai (providers) / pi-agent-core (UI-free loop) / pi-tui / pi-coding-agent — embeddable four ways (SDK, JSONL mode, JSON-RPC stdio, print mode).
- **No-MCP argument**: popular MCP servers cost 13–18k tokens of schemas at boot; CLI tools + on-demand READMEs are cheaper and composable. Honest caveat from his own benchmark: "the protocol is just plumbing" — well-designed tools matter more than transport.
- **Security honesty**: "as soon as your agent can write and run code, it's pretty much game over" — permission prompts are not containment; isolation is OS/VM-level; project trust gates *loading* repo extensions, explicitly not a security boundary.

## 3. LangChain / LangGraph / deepagents

- **Harness = model + tools + middleware + prompt.** LangChain 1.0 converged on six hooks (`before_agent`, `before_model`, `wrap_model_call`, `wrap_tool_call`, `after_model`, `after_agent`); the whole deepagents harness is middleware over `create_agent`. Maps 1:1 to Claude Code's hook events.
- **The todo tool is a no-op by design** — planning is context engineering that keeps long trajectories on track, not orchestration.
- **Interrupt/resume over durable checkpoints** is the production approval pattern: `interrupt(payload)` checkpoints state; `Command(resume=value)` — possibly days later, from another process/user — resumes; pre-interrupt code must be idempotent; supports edit-before-approve. This is the mechanical basis for owner-routed multiplayer approvals.
- **Namespace tuples on a semantic store** (`(org, user, ...)` with runtime templating) are the memory-scoping mechanism; LangMem layers semantic/episodic/procedural types with hot-path vs background formation.
- **Harness engineering is measurable**: deepagents-cli went 52.8 → 66.5 on Terminal Bench 2.0 with the model fixed — via verify-before-exit checklists, startup context mapping, loop detection, reasoning-budget shaping. Caveats: tunings are model-specific; guardrails are scaffolding expected to age out.
- **Context engineering**: write/select/compress/isolate; offload large tool outputs to files; "context rot" (Chroma) justifies compaction + offloading; subagents isolate context at up to 15× token cost.

---

## 4. Synthesis → design moves

| Evidence | Design response (DESIGN.md §) |
|---|---|
| opencode #20067, share read-only | Principals on every event; join tokens; roles (§5) |
| Multiplayer agents need requester identity and approval authority in the data model, not in UI metadata | Immutable `author`; `executedAs/authorizedBy` chain; owner-only approval resolution (§4.1, §6) |
| LangGraph interrupt/resume | Approvals as durable ledger events, async cross-device (§6.3) |
| Per-session sandbox cold starts dominate latency, even for turns that never touch a file | Pure/grounded tool split; lazy workspace leases (§7) |
| pi minimal core + session tree | <1k-token prompt, 4+3 tools, id/parentId ledger tree (§4, §9) |
| Memory injected once per prompt, truncated, or failing silently never reaches the model | Identity card in system prompt; mid-turn re-anchor; subagent memory slices; rerank wired in; no silent failure; engineering memory first-class (§8) |
| LangMem namespaces; privacy enforced at retrieval, not in the list view | Namespace tuples; redaction inside retrieval; org writes via the approval router (§8.1, §8.6) |
| deepagents harness engineering | Middleware spine; verify-before-exit; loop detection as replaceable built-ins (§9) |
| pi MCP token measurements | MCP lazy-connect + on-demand schemas; CLI-tools-plus-README preferred (§11.4) |

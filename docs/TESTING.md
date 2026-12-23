# Testing architecture

> The goal: the strongest test suite in the harness category. Not "more tests" — **the right seven layers**, each catching a failure class the others can't, all runnable on a laptop, with the expensive layers pinned and budgeted. Every failure mode that [`DESIGN.md`](DESIGN.md) designs against exists as a named regression test here before the code that prevents it is considered done.

The prime directive: **the harness must be testable without a model.** Layers 1–5 run with zero network and zero LLM calls (deterministic fakes + recorded cassettes); only layers 6–7 spend tokens, and they run on pinned models with explicit budgets. This is what makes the suite strong — most harness projects can only test what a live model happens to do today.

---

## Layer 1 — Property-based core (the ledger is math)

The ledger and its projections are pure functions of event sequences — ideal territory for property testing (fast-check). Thousands of generated event trees per run.

- **Projection determinism**: for any event tree and leaf, `contextProjection(tree, leaf)` is identical across processes, across replays, and after export→import round-trip. (This property is what makes multiplayer and crash-recovery correct *by construction* — it must never regress.)
- **Append-only invariants**: no operation mutates an existing event; forks never orphan events; the active-leaf walk always terminates at root.
- **Attribution totality**: every generated event carries a principal; any constructor path that could produce an author-less event is a compile error *and* a runtime property test.
- **Compaction safety**: for any tree, compaction never cuts between a tool call and its result; identity-card and org-policy blocks are present in the projection after any number of compactions; token count of the projection never exceeds the configured window.
- **Concurrency**: N writers appending through the store serialize to a total order with no lost events (SQLite WAL + single-writer discipline, hammered by a property test with real concurrent processes, not mocked locks).

## Layer 2 — The authz matrix (exhaustive, generated)

A viewer able to approve the owner's tool calls is the class of bug this layer makes structurally impossible to ship. We do not write authz tests by hand; we **generate the full matrix**:

- Cartesian product of {role: owner, driver, viewer, non-member} × {every API route} × {resource ownership: own, other's, none} — each cell asserts allow or deny. A new route without matrix entries **fails CI** (route table introspection). Today that's ~40 routes × 4 roles × 3 ownerships ≈ 500 generated cases; the suite grows automatically with the API.
- Capability-broker properties: only the capability owner (or delegation-grant holder) can resolve an approval; grants expire on schedule; revocation takes effect on the next call; `executedAs`/`authorizedBy` chains on tool events always resolve to a live grant or approval event (auditability as an invariant).
- **Permission fuzzing**: generated policy files (random pattern maps) × generated tool calls → the engine's decision must match a slow reference implementation. Bash pattern matching is fuzzed against parsed-command corpora (the `rm -rf` in `git commit -m "rm -rf"` must not match).
- **Isolation red-team suite**: scripted attempts to cross boundaries — B invoking A-owned capabilities without approval, a viewer chatting, a child agent exceeding its parent's grant scope, a forged principal on the WS handshake, a join token replayed after expiry. Every one must fail *at a named check*, and the suite asserts which check fired.

## Layer 3 — Memory correctness (the known failure modes, as fixtures)

Each known memory failure mode is a named fixture file; the suite reads like a failure catalog:

- **`typed-diff.fixtures`**: sentence pairs mutating dates/numbers/money/counts (cosine lookalikes that naive dedup would merge) → must return `update_required`, never `duplicate`. Includes the known-open person-substitution gap ("alice owns X" → "bob owns X") as an `expected-fail` marker that flips to required when we close it.
- **Dedup calibration**: the threshold constants are pinned to fixture corpora (near-dupes that must merge, distinct pairs that must not) — changing a threshold without updating fixtures fails.
- **Two-pass dedup under lag**: simulated index-lag (writes visible to the recent-window scan but not the vector index) → burst saves within the window still dedup.
- **Namespace isolation (leak tests)**: generated multi-user, multi-team, multi-project memory corpora → for every (viewer, query) pair, assert not one record outside the viewer's reachable namespaces appears in results, *including* redaction mode (org-private returns existence + sizes, never content, and provenance labels are stripped — the "one question to the assistant away" rule as a test).
- **Chain algebra**: property tests — one active head per chain under any interleaving of save/supersede/link/expire; sync-merge of two divergent chain logs converges with both heads surfaced, never a silent overwrite.
- **Retrieval evals (no model needed)**: a labeled relevance corpus (query → relevant/noise memory sets, seeded with cases where the relevant and noise cosine ranges overlap) scores recall@k and rerank lift in CI. A rerank regression is a red build, not a vibe.
- **No-silent-failure**: fault injection on every retrieval component (embedder down, index corrupt, store locked) → assert a `memory.retrieval_failed` ledger event exists for every failed injection. A test walks the retrieval code path for `catch` blocks that don't emit — grep-based lint, crude and effective.
- **Injection presence**: for any assembled context, if the store holds `always_inject` records for the acting principal, the identity card is present in the projection — after compaction, after 50 turns, in a subagent's spawn prompt. (A dropped identity card, as an invariant.)

## Layer 4 — Multiplayer simulation (deterministic chaos)

A simulation driver runs N scripted virtual clients against a real server in-process, with a virtual clock and fault schedule — every run seeded, every failure reproducible from its seed:

- Scripted scenarios: join/leave storms, steering-vs-queue interleavings, the A/B approval dance (approve from a second device mid-turn), fork-while-running, draft conflicts.
- **Fault schedule**: kill the server mid-turn and restart (resume from ledger, zero lost events); drop WS connections randomly (cursor-based catch-up must produce byte-identical timelines across clients); partition a client for 10 minutes (reconnect converges).
- **Convergence property**: at quiesce, all clients' timeline projections are identical, and equal to a fresh replay from the ledger.
- Runs in CI at 8 clients × 2k events; nightly at 64 clients × 100k events.

## Layer 5 — Fleet + workspace + protocol

- **Scheduler**: property tests on budget algebra (children's budgets sum ≤ parent's; exhaustion always terminal; abort propagates to the whole lineage tree within one scheduling quantum); fairness (an interactive turn enqueued behind 1,000 fleet agents starts within one slot release); depth caps.
- **Workflow resume**: run a 500-spawn scripted workflow with fake agents, kill at random points (seeded), resume — completed spawns replay from journal, exactly the incomplete tail re-executes.
- **Workspace lifecycle**: lazy attach fires on first grounded call only (a pure-tools conversation asserts *zero* workspace API calls — the G1 regression test); snapshot/detach/reattach round-trips file state; worktree strategy isolates parallel writers (two agents editing the same file converge to two branches, not a corrupted tree); lease TTLs reap.
- **Protocol conformance**: the OpenAPI spec is tested against the live server (schemathesis-style generative fuzzing: every route, generated payloads, no 500s, error shapes match spec); SDK round-trip tests are generated from the spec so SDK drift fails CI.
- **Chaos on drivers**: container driver with a killed daemon, remote driver with injected disconnects → sessions survive, ledger records `workspace.detached`, next grounded call reattaches.

## Layer 6 — Model-in-the-loop evals (recorded first, live nightly)

Two modes, same tests: **cassette mode** (recorded provider streams — SSE byte streams on disk, replayed; runs in PR CI, free, deterministic) and **live mode** (pinned model IDs, nightly + release, budgeted).

- **Harness behavior suite**: does the loop handle malformed tool calls, mid-stream aborts, provider 429/529 storms, context-window overflow → compaction → continue? Cassettes for each provider's quirks (the pi lesson: providers differ in the weeds; we record the weeds).
- **Memory adherence** (the "agent ignores my preferences" eval): seeded preference corpus → scripted coding tasks → grader (small model + rubric) scores whether output actually reflects the preferences (line length honored, framework choice followed, "never restart containers" respected). Scored per preference category; tracked over time; a drop is a release blocker. This eval *is* the product promise of G5.
- **Subject-taxonomy fidelity**: reflection over fixture transcripts → saved records' type/subject classifications scored against labels; acquisition determinism measured across 5 runs (save-count variance on identical input, with a max bound).
- **Multiplayer prompting**: scripted two-author sessions → does the model attribute correctly ("alice asked for X, bob asked for Y"), address the right person, anticipate owner-routed approvals?
- **Benchmarks**: Terminal-Bench 2.0 (headless one-shot mode) nightly on pinned models — harness regressions are bugs; SWE-bench-lite weekly; a small in-repo bench of 20 tasks exercising *our* differentiators (memory-dependent tasks, multi-user tasks) that no public bench covers.

## Layer 7 — Performance gates (budgets as tests)

Every number in DESIGN.md §7.4 is a CI assertion, measured on the CI class of machine with variance bounds, trend-tracked:

| Gate | Budget | Where |
|---|---|---|
| Binary startup → ready | < 80ms | every PR |
| Pure-turn overhead (excl. provider) | < 100ms | every PR |
| Ledger append | > 5k events/s sustained | every PR |
| Context projection @ 10k events | < 50ms | every PR |
| Memory retrieval end-to-end (local embed + search + rerank) | < 150ms | every PR |
| WS fan-out to 64 clients | < 100ms p99 | nightly |
| 1,000-agent fleet, fake agents | scheduler overhead < 5% wall clock | nightly |
| Memory store @ 1M records | retrieval < 400ms | weekly |

## Mechanics

- **Runner**: Bun test (fast-check for properties); one `bun test` runs layers 1–5 + cassette 6 on a laptop in < 90s — the whole point is that contributors run the real suite locally, always.
- **Tiers**: PR (layers 1–5, cassettes, perf-PR gates) · nightly (live evals, 64-client sim, fleet-scale, benches) · weekly (1M-record scale, SWE-bench) · release (everything + full red-team suite).
- **Flake policy**: zero tolerance in layers 1–5 (deterministic by construction — a flake there is a real concurrency bug, quarantine + P1); live-eval layers report score distributions, not pass/fail booleans.
- **Coverage floors**: mutation testing (StrykerJS) on the three load-bearing modules — ledger, capability broker, memory chokepoint — with a mutation-score floor, because line coverage lies exactly where it matters most.
- **Fixtures as product**: the fixture corpora (typed-diff pairs, relevance labels, policy fuzz seeds, cassettes) are versioned in-repo under `fixtures/` and documented — they encode the failure modes this design targets, and are arguably the most valuable artifact in the repo.

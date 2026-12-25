# Benchmarking LM Harness

Research snapshot from December 19, 2026. The published figures below cover full benchmarks. LM's local pilot covers selected software tasks.

## Where things stand, December 21, 2026

LM is meant to run many pieces of work at once and finish sooner at the same accuracy as the plain CLI. That is the goal, and no run has shown it yet. The runs up to December 21 mostly measured something else: one tightly coupled task, split between agents.

### GPT-6.3 Astra, max effort, 18 Software tasks, one attempt each

| Setup | Passed | Mean coding time | Estimated cost per task |
| --- | ---: | ---: | ---: |
| LM Solo, one worker | 12/18 | 17.1 min | $3.55 |
| LM Swarm, orchestrator picks the team | 10/18 | 24.9 min | $11.74 |
| Published Codex CLI, five attempts each | 65/90 | not comparable | not comparable |

All 36 LM grades were checked again against the raw grader receipts. LM build `434696f`.

* **Solo is not shown to be worse than plain Codex.** The published rate predicts 13 passes in 18. Solo got 12. On the nine tasks with a local plain Codex run, Solo, Swarm and plain Codex each passed five.
* **Swarm did look worse when one task was split between agents.** It cost more on all 18 tasks, was slower on 15, and missed four tasks that published Codex passed five times out of five. Solo missed one of those four. With one attempt per task, the gap between Solo and Swarm is not statistically reliable (exact McNemar p = 0.63).
* **The early sweeps were not a like-for-like test.** Until `5714c9c`, benchmark mode swapped Codex's own coding tools for LM's versions. Do not pool those runs with later ones.
* **There is no live result for many tasks at once.** The one attempt, all 18 tasks in a single request, stopped after 1.7 seconds with no workers started, most likely because the Codex weekly limit was used up.

### LM no longer replaces the CLIs' own tools

`5714c9c` fixed Codex in benchmark mode only. Claude workers still lost their built-in tools there, and any host started without `--native-tools` replaced the tools of both CLIs. Now every coding agent runs Claude Code or Codex with its own tools by default, and LM only coordinates them. Read-only agents, shared team or member accounts, and API-key sessions still use LM's tools.

In benchmark mode Claude workers run in Claude Code's sandbox with no network, no user settings and no prompts. The plain CLI control uses the same flags, from `claudeBenchmarkArgs`. A live check confirmed that network access and writes outside the project are blocked.

An 18-worker rehearsal then exposed two ways LM could lose Claude Code's work. LM closed Claude Code at its first reply, which killed any command or subagent still running in the background and left the task unfinished. It also stopped Claude Code after three minutes without output, even during a long command. LM now waits for both. Runs before this fix can include tasks lost this way.

### The test for many tasks at once: all 18 Software tasks in one request, Claude Opus 5.5, max effort

Give LM's orchestrator and one plain Claude Code session the same single request with all 18 tasks. The request sets no limit on helpers and does not say how to split the work. The LM host allows 18 workers at once, so its default of eight is not a cap.

* **Main measure:** time from sending the request until all work has settled. Report it beside tasks passed. A faster run that passes fewer tasks is not a win.
* **Also report:** estimated cost, peak workers, which accounts were used, and any agent that read files outside its workspace. Grading files are on the same disk, so audit every transcript.
* **Accounts:** both sides use the Claude accounts saved in LM. LM may switch between them. The plain CLI stays on one, so a usage limit can stop it. Report that as a limit, not a miss.
* **Machine:** both sides run one after the other on the same Mac, with 14 CPUs and 9.7 GiB shared by all Linux environments. Both requests state this. Memory pressure can lower either score.
* **Limits:** one attempt per side shows whether the setup works and whether a gap is large. It cannot settle a small difference. Earlier LM work already used these tasks, so they are development data.

A rehearsal on December 21 gave each side a trivial request: run one command in each of six folders, at high effort. Both ran all six at once. Plain Claude Code settled in 25 seconds and LM in 49. LM took 17 seconds to send out the work and another 15 to close the request after the last worker finished. That measures coordination overhead only.

## Direct comparisons for the exact models

| Benchmark and evaluator | GPT-6.3 Astra | Claude Opus 5.5 | What it measures |
| --- | ---: | ---: | --- |
| [Terminal-Bench 4.1 · Vals AI, Mini-SWE-agent](https://www.vals.ai/benchmarks/terminal-bench-4-1) | 71.72% | 62.12% | Terminal tasks across disciplines |
| [ProgramBench · Vals AI](https://www.vals.ai/benchmarks/programbench?task=almost) | 18.50% | 18.50% | Rebuild programs from scratch |
| [Vibe Code Bench 1.1.1 · Vals AI, OpenHands](https://www.vals.ai/benchmarks/vibe-code-v1-1-1) | 85.22% | 78.49% | Build web applications from specifications |
| [Code Migration 1.1 · OpenAI release report](https://openai.com/index/introducing-gpt-6-3-astra/) | 89.6% | 80.5% | Preserve behavior when porting programs |

For Terminal-Bench, Vals reports $5.53 and 32m31s per test for Astra, $13.48 and 56m46s for Opus. These figures apply to that evaluator and its pricing. The [OpenAI release report](https://openai.com/index/introducing-gpt-6-3-astra/) reports 67.3% and 65.8% respectively for Terminal-Bench 4.1. Keep evaluator, agent, effort, limits, version and model together. Neither pair of scores is a target for a four-task subset.

## Which test answers the swarm question?

[Vals Swarm Speed](https://www.vals.ai/benchmarks/swarm_speed) compares a single agent to four at matched quality. It reports 1.3–1.8× speedup on software tasks across the tested models, with about three times the token use overall. The study measures time to a shared quality threshold. LM's binary pass metric is different. [Snorkel](https://research.snorkel.ai/thoughts/agent-swarms-task-structure/) tested one, four and eight agents with GPT-6 Astra and Opus 5.5. Its model label does not identify Astra 6.3. These are experimental designs to learn from.

## Frozen public software pilot

Use [Terminal-Bench 4.1.0](https://github.com/harbor-framework/terminal-bench/tree/4070d6cef56a7d20cb5dc98d5e10ada88a6b9440/tasks). The [manifest](../scripts/terminal-bench-4.1-split.json) records task versions, tree hashes, metadata digests, and declared resources. Selection used public names and metadata before model runs. None of the selected tasks declares a GPU requirement. Full-suite [Harbor instructions](https://www.tbench.ai/docs) require GPU access for some tasks. Check CPU architecture, images, storage and the separate verifier in development before attempting the held-out split.

* Use session-window-debug and payments-pipeline-fix only for integration and development. No weight training. Keep benchmark content out of training data.
* Hold out distributed-dedup, mvcc-lsm-compaction, vf2-speedup-networkx and wal-recovery-ordering. This is a purposive sample of software tasks. Leave all other tasks unused. Freeze LM and the grading environment first.
* For each exact model, compare one worker with two independent workers. Count coordinator time and tokens. Use identical instructions, resources and limits per task, isolate each run and balance order. Keep grading inputs separate from the agents. Report any provider fallback as a configuration failure. Do not mix model families within a run.
* Run each configuration once per task for the pilot. Report every outcome and timeout. Track task start, assignment, acceptance, first tool call, simultaneous work, last change, grading, completion, approval wait, job retries, and unanswered questions. Measure wall time to verified delivery, score, total tokens and available cost data separately. A subscription charge is not a token price.
* Compare speed only for matched successful tasks and publish raw rows, failures, versions, split, budgets and grader receipts. An agent producing a correct patch after the deadline fails the on-time metric. Reserve untouched tasks for future changes. Do not claim a suite ranking from this sample.

### Solo is the control

Pair Solo and Swarm on the same task at the same LM revision, model and effort. Compare verifier passes and clean deliveries separately. Keep both first attempts.

If a confirmed host crash, database failure, other Harness bug or grading failure affects either attempt, exclude that pair from both scores and the cost and time averages. Report the affected mode, cause, evidence and excluded count separately. Keep any recovered grade for diagnosis. Report an empty sample as unscored. A wrong submission from a healthy run still counts as a miss. Flag a disputed verifier check alongside its original result.

If the verifier could not read the submission, correct the transfer and verify the same sealed files. Keep both receipts and check every file hash. If the prompt omitted required submission paths, disclose the original grades and repeat both modes in clean checkouts with the same public path list.

Treat the mixed ten-task Software and ML sample as development data. Keep retests separate from unseen tasks. For a before-and-after comparison, use only tasks with eligible pairs on both revisions. Show each revision's full eligible sample separately.

For the small pilot, flag every task Solo passes or delivers that Swarm misses. Report Swarm-only wins alongside those misses. Require Swarm to retain Solo's successes before claiming a speed or cost advantage. This is a regression check on this sample. A larger study should define an acceptable completion gap before running fresh tasks.

Run the host-only load test separately. A successful run with simulated providers establishes scheduling behavior. It cannot establish model ability, cost, or reliable live scaling.

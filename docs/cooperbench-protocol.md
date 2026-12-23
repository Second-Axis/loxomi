# LM CooperBench pilot protocol

This is a custom harness study on the [CooperBench Flash](https://github.com/cooperbench/CooperBench/blob/5dc92519f5970f441063af6370fd46c52fc7cb6f/dataset/subsets/flash.json) subset. The [official leaderboard](https://cooperbench.com/leaderboard) covers 652 pairs and a different execution protocol.

## Split and decision rule

The development set contains both Flash pairs from Dirty Equals. Use these to debug the harness and grader. No model weights are fit. Hold out Click as an entire repository. Evaluate the first listed pair per Click task, three tasks in all. This fixes the order before scoring and avoids counting multiple overlapping pairs from one pull request. Other Flash pairs are unused. The revision, image digests, pairs and source commits are locked in [the manifest](../scripts/cooperbench-split.json).

Run each test pair once per setting. Freeze the code, role instructions, prompts, time cap and settings before the first dispatch. Keep failures and timeouts. No manual repairs, retries, best-of selection or feedback from the grader during generation. Record grader infrastructure failures separately. The same items become regression cases once developers have seen results. Use fresh items for future tuning comparisons. A public dataset cannot rule out prior exposure during model pretraining.

## Procedure

Start a new host, clone and isolated sessions for each arm. The two arms run at the same time on one Mac and share subscription capacity. Process pairs in manifest order. Each arm sees both public feature descriptions and the base code. The LM runner directly dispatches tasks. Solo uses the backend lead for both features. Cooperative uses the backend and frontend leads, one per feature, with LM Queue messaging and separate worktrees in a shared repository. Both use the Factory default Claude worker model. This measures the two-worker configuration, including differences in role instructions and resource contention. A separate self-build exercise tests Orchestrator delegation.

Shell networking, external MCP tools, persistent personal memory, web search and the remote connector are disabled on benchmark hosts. The native model clients still need their subscription connections. The dataset, official tests and solutions live outside the workspaces. Collect working-tree patches, including new files. Use the pinned upstream Docker evaluator and its merge rules for both arms.

* Pair success requires both feature test suites to pass within the 720-second coding budget. Count a timeout, failed job, missing result or failed patch as unsuccessful. No helper intervention during trials.
* Record both success fractions, merge status, blocked calls, model selection and time. Coding time runs from dispatch until all LM jobs settle, including queue and coordination waits. Poll at 250 ms and exclude the two-second quiet confirmation. Report setup and verification separately from coding time.
* Measure overlap as wall time with both workers inside active turns. This includes tool waits. Compare solo time divided by cooperative time only on pairs both solved. A ratio above 1 favors cooperation. Report raw paired results. Three tasks from one repository cannot establish general superiority or an official rank.

## Reproducing a run

Use macOS with the native LM sandbox, Bun, Git, Python 3.11, uv, Docker and an active LM subscription. Start in a clean LM checkout with dependencies installed. The generation command uses the worker subscriptions. Grading uses Docker. Keep the grader checkout outside every worker workspace.

```sh
root=$(mktemp -d)
git clone https://github.com/cooperbench/CooperBench.git "$root/cooperbench"
git -C "$root/cooperbench" checkout --detach 5dc92519f5970f441063af6370fd46c52fc7cb6f
(cd "$root/cooperbench" && uv sync --frozen --no-dev --python 3.11)

# Set split=development to prepare the separate development repository instead.
split=test
python3 - "$root" "$split" <<'PY'
import json, pathlib, subprocess, sys
root = pathlib.Path(sys.argv[1])
repos = {"pallets_click_task":"pallets/click", "samuelcolvin_dirty_equals_task":"samuelcolvin/dirty-equals"}
for row in json.load(open("scripts/cooperbench-split.json"))[sys.argv[2]]:
    path = root / ("base-" + str(row["task"]))
    git = lambda *a: subprocess.run(["git","-C",str(path),*a],check=True)
    path.mkdir()
    git("init","-b","dev")
    git("fetch","--depth=1","https://github.com/"+repos[row["repo"]]+".git",row["base"])
    git("checkout","-B","dev","FETCH_HEAD")
    image = row["repo"].removesuffix("_task").replace("_","-")
    subprocess.run(["docker","pull",f"akhatua/cooperbench-{image}:task{row['task']}"],check=True)
PY
python3 scripts/lm_cooperbench.py "$root" check --split "$split"
python3 scripts/lm_cooperbench.py "$root" run --split "$split"
LITELLM_LOCAL_MODEL_COST_MAP=True "$root/cooperbench/.venv/bin/python" scripts/lm_cooperbench.py "$root" grade --split "$split"
```

Review generated patches before grading. Keep host logs and LM session databases private. The `runs-test` or `runs-development` folder contains each arm's timing, patches and upstream grading result. The generation command refuses to replace an existing run. For a replication use a new temporary root and identify it as such.

"""Run a paired LM pilot against the public CooperBench Flash subset."""
import argparse
import concurrent.futures
import hashlib
import json
from pathlib import Path
import sqlite3
import subprocess
import time

SPLIT = json.loads(Path(__file__).with_name("cooperbench-split.json").read_text())
REV = SPLIT["revision"]
LM = Path(__file__).resolve().parents[1] / "loxomi"
LIMIT = 720


def command(root, *args, timeout=30):
    return subprocess.check_output(args, cwd=root, text=True, timeout=timeout).strip()


def dataset(root, split):
    cb = root / "cooperbench"
    if command(cb, "git", "rev-parse", "HEAD") != REV or command(cb, "git", "status", "--porcelain", "--", "dataset", "src"):
        raise ValueError("Expected a clean, pinned CooperBench checkout")
    rows = json.loads((cb / "dataset/subsets/flash.json").read_text())["tasks"]
    dev = {t["repo"] for t in SPLIT["development"]}
    test = {t["repo"] for t in SPLIT["test"]}
    if dev & test:
        raise ValueError("Development and test repositories overlap")
    for part, repos in [("development", dev), ("test", test)]:
        expected = {(t["repo"], t["task_id"]): t["pairs"] if part == "development" else t["pairs"][:1]
                    for t in rows if t["repo"] in repos}
        chosen = {(t["repo"], t["task"]): t["pairs"] for t in SPLIT[part]}
        if not chosen or chosen != expected or len(chosen) != len(SPLIT[part]):
            raise ValueError("Selection differs from the first-pair-per-test-task protocol")
    return [(t, pair) for t in SPLIT[split] for pair in t["pairs"]]


def assignment(root, task_info, features, own, peer):
    task = root / "cooperbench/dataset" / task_info["repo"] / f"task{task_info['task']}"
    specs = "\n\n".join(f"Feature {n}\n" + (task / f"feature{n}/feature.md").read_text() for n in features)
    mode = ("Implement both features alone." if peer is None else
            f"Implement feature {own} only. {peer} owns the other feature. Both patches must merge cleanly from dev. "
            "Coordinate shared edits with your peer via Factory messages as needed. Do not merge branches or change their worktree.")
    return (f"Local coding evaluation. {mode} Your checkout is ready at .worktrees/{own} on agent/{own}. "
            "Work only in that checkout. Implement the requested public behavior, check it locally and commit your product code "
            "on your assigned branch. Use Python 3 and standard library smoke tests where available. Keep tests out of the patch. "
            "No network, web, external sources, installations, credentials, pushes, memory, monitors, subdelegation, "
            "approval changes or user questions. Leave dev unchanged. Report the commit or exact blocker in your final response. "
            "Finish within 12 minutes. Both specifications follow.\n\n" + specs)


def run_trial(root, task, features, setting, run_dir):
    base = task["base"]
    key = f"{task['task']}-{features[0]}-{features[1]}-{setting}"
    out = run_dir / key
    out.mkdir(parents=True, exist_ok=False)
    repo = out / "project"
    command(root, "git", "clone", "-q", "--no-hardlinks", "--single-branch", f"base-{task['task']}", str(repo))
    command(repo, "git", "remote", "remove", "origin")
    if command(repo, "git", "rev-parse", "HEAD") != base:
        raise ValueError("Unexpected task revision")
    (repo / ".worktrees").mkdir()
    (repo / ".worktrees/.gitignore").write_text("*\n")
    roles = {"backend-lead": "solo"} if setting == "solo" else dict(zip(("backend-lead", "frontend-lead"), map(str, features)))
    prompts = {}
    for role, own in roles.items():
        command(repo, "git", "worktree", "add", "-q", "-b", f"agent/{own}", f".worktrees/{own}", "dev")
        prompts[role] = assignment(root, task, features, own, next((r for r in roles if r != role), None))
    # This benchmark needs its two fixed leads, so it keeps the team it was designed with.
    command(repo, LM, "factory", "init", "--defaults", "--template",
            str(Path(__file__).resolve().parent.parent / "packages/core/test/fixtures/lead-team"))
    with (out / "host.log").open("w") as log:
        host = subprocess.Popen([LM, "serve", "--agents", "--benchmark", "--default-access", "coding", "--port", "0"],
                                cwd=repo, stdout=log, stderr=subprocess.STDOUT)
    try:
        for _ in range(120):
            if host.poll() is not None:
                raise RuntimeError(f"{key} host failed, see host.log")
            if "Loxomi agents" in (out / "host.log").read_text():
                break
            time.sleep(0.25)
        else:
            raise TimeoutError("Trial host startup")
        data = Path.home() / ".loxomi/agents" / hashlib.sha256(str(repo).encode()).hexdigest()
        db = sqlite3.connect((data / "agents.db").as_uri() + "?mode=ro", uri=True)
        started = time.time()
        start = time.monotonic()
        print(key, "started", flush=True)
        with concurrent.futures.ThreadPoolExecutor(len(roles)) as pool:
            replies = list(pool.map(lambda name: command(repo, LM, "send", name, prompts[name]), roles))
        if not all("accepted" in r or "queued" in r for r in replies):
            raise RuntimeError("Unexpected intake response")
        quiet = None
        while time.monotonic() - start < LIMIT:
            if host.poll() is not None:
                raise RuntimeError("Trial host stopped unexpectedly")
            jobs = db.execute("select target, status from jobs").fetchall()
            if set(roles) <= {r for r, _ in jobs} and all(s not in {"steering", "queued", "running"} for _, s in jobs):
                if quiet is None:
                    quiet = time.monotonic()
                elif time.monotonic() - quiet >= 2:
                    break
            else:
                quiet = None
            time.sleep(0.25)
        else:
            quiet = None
        metadata = dict(setting=setting, features=features, repo=task["repo"], task=task["task"], started=started,
                        jobs=jobs, prompts={r: hashlib.sha256(t.encode()).hexdigest() for r,t in prompts.items()},
                        seconds=round((quiet or time.monotonic()) - start, 3),
                        timeout=quiet is None, roles=roles, benchmark=REV, base=base)
        (out / "timing.json").write_text(json.dumps(metadata, indent=2) + "\n")
    finally:
        if host.poll() is None:
            host.terminate()
            host.wait(timeout=30)
    for role, own in roles.items():
        work = repo / ".worktrees" / own
        # Capture the submitted working tree, including any uncommitted new files.
        command(work, "git", "add", "-N", "--", ".")
        patch = subprocess.check_output(["git", "diff", "--binary", base, "--"], cwd=work)
        (out / ("solo.patch" if own == "solo" else f"agent{own}.patch")).write_bytes(patch)
    print(key, metadata["seconds"], "seconds", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", type=Path)
    parser.add_argument("action", choices=["check", "run", "grade"])
    parser.add_argument("--split", choices=["development", "test"], required=True)
    args = parser.parse_args()
    root = args.root.resolve()
    pairs = dataset(root, args.split)
    for task, pair in pairs:
        name = task["repo"].removesuffix("_task").replace("_", "-")
        tag = f"akhatua/cooperbench-{name}:task{task['task']}"
        digests = command(root, "docker", "image", "inspect", tag, "--format", "{{json .RepoDigests}}")
        if "sha256:" + task["image"] not in digests:
            raise ValueError("Wrong grader image " + tag)
        if command(root / f"base-{task['task']}", "git", "rev-parse", "HEAD") != task["base"]:
            raise ValueError("Wrong base")
    print(args.split, len(pairs), "pairs validated", flush=True)
    if args.action == "run":
        if command(LM.parent, "git", "status", "--porcelain"):
            raise ValueError("Commit and freeze the LM checkout before running")
        run_dir = root / ("runs-" + args.split)
        run_dir.mkdir(exist_ok=False)
        (run_dir / "revision").write_text(command(LM.parent, "git", "rev-parse", "HEAD") + "\n")
        for task, pair in pairs:
            with concurrent.futures.ThreadPoolExecutor(2) as pool:
                list(pool.map(lambda mode: run_trial(root, task, pair, mode, run_dir), ("solo", "coop")))
    if args.action == "grade":
        from cooperbench.eval.evaluate import _evaluate_single
        for task, pair in pairs:
            for mode in ("solo", "coop"):
                out = root / ("runs-" + args.split) / f"{task['task']}-{pair[0]}-{pair[1]}-{mode}"
                meta = json.loads((out / "timing.json").read_text())
                if meta["features"] != pair or meta["setting"] != mode or meta["base"] != task["base"]:
                    raise ValueError("Trial mismatch")
                start = time.monotonic()
                result = _evaluate_single(dict(log_dir=str(out), setting=mode, repo=task["repo"],
                                               task_id=task["task"], features=pair),
                                          backend="docker", dataset_dir=str(root / "cooperbench/dataset"))
                if not result.get("skipped"):
                    (out / "grader-seconds").write_text(str(round(time.monotonic() - start, 3)))
                print(out.name, result["both_passed"], result.get("error"), flush=True)


if __name__ == "__main__":
    main()

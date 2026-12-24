// Where an agent's tool calls worked (#178), so the conversation header can show the branch of a
// worktree the agent made itself with bash: the shell parser, the native CLI callback, LM's own
// tools, and the record surviving a host restart. Zero network, zero model.
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Ledger } from "../src/ledger";
import { CapabilityBroker } from "../src/policy/broker";
import { AgentLoop } from "../src/agent/loop";
import { FakeProvider } from "../src/agent/provider";
import { coreTools } from "../src/agent/tools";
import { LocalWorkspace, WorkspaceManager } from "../src/agent/workspace";
import { AutoEngine } from "../src/engines/auto";
import { speaking } from "./speaking";
import { cdTarget, workdirOf } from "../src/agent/workdir";
import type { Adapter, Attempt } from "../src/engines/session";
import type { Principal } from "../src/types";

const root = "/repo";
const user = { kind: "user", id: "owner", name: "owner" } as const satisfies Principal;

test("a top-level cd moves the shell; later cds resolve from there", () => {
  expect(cdTarget("cd .worktrees/agent-x && git status", root)).toBe("/repo/.worktrees/agent-x");
  expect(cdTarget("cd /abs/wt; bun test", root)).toBe("/abs/wt");
  expect(cdTarget("cd .worktrees && cd x\nls", root)).toBe("/repo/.worktrees/x");
  expect(cdTarget("cd -P -- '.worktrees/with space' || exit 1", root)).toBe("/repo/.worktrees/with space");
  expect(cdTarget('cd ".worktrees/q\\"x" && pwd', root)).toBe('/repo/.worktrees/q"x');
  expect(cdTarget("cd ~/work/repo && pwd", root)).toBe(join(homedir(), "work/repo"));
  expect(cdTarget("cd $HOME/x", root)).toBe(join(homedir(), "x"));
  expect(cdTarget("cd", root)).toBe(homedir());
  expect(cdTarget("cd .worktrees/x 2>&1 && make 2>&1 | tail -3", root)).toBe("/repo/.worktrees/x");
  expect(cdTarget("cd ../other && cd ..", "/repo/a")).toBe("/repo");
});

test("a cd in a subshell, a pipeline, a background job or a here-document leaves the shell where it was", () => {
  expect(cdTarget("(cd .worktrees/x && make) && ls", root)).toBeUndefined();
  expect(cdTarget("echo $(cd x; pwd)", root)).toBeUndefined();
  expect(cdTarget("cd x | cat", root)).toBeUndefined();
  expect(cdTarget("ls | cd x", root)).toBeUndefined();
  expect(cdTarget("cd x & wait", root)).toBeUndefined();
  expect(cdTarget("cat > s.sh <<'EOF'\ncd /elsewhere\nEOF\nbash s.sh", root)).toBeUndefined();
  expect(cdTarget("cat <<-EOF > f\n\tcd /elsewhere\n\tEOF\ncd wt", root)).toBe("/repo/wt");
  expect(cdTarget("git status # cd x", root)).toBeUndefined();
  expect(cdTarget("echo cd x && git -C .worktrees/x log", root)).toBeUndefined();
});

test("an unknowable target gives none", () => {
  expect(cdTarget("cd -", root)).toBeUndefined();
  expect(cdTarget("cd $WT && ls", root)).toBeUndefined();
  expect(cdTarget("cd `git rev-parse --show-toplevel`", root)).toBeUndefined();
  expect(cdTarget("cd ~other/x", root)).toBeUndefined();
  expect(cdTarget("cd 'unterminated", root)).toBeUndefined();
});

test("writes give their folder; reads, searches and plain commands give none", () => {
  expect(workdirOf("Write", { file_path: "/repo/.worktrees/x/src/a.ts" }, root)).toEqual({ dir: "/repo/.worktrees/x/src", moved: false });
  expect(workdirOf("Edit", { file_path: "src/a.ts" }, "/repo/.worktrees/x")).toEqual({ dir: "/repo/.worktrees/x/src", moved: false });
  expect(workdirOf("NotebookEdit", { notebook_path: "/n/b.ipynb" }, root)).toEqual({ dir: "/n", moved: false });
  expect(workdirOf("write", { path: "notes/a.md", content: "" }, root)).toEqual({ dir: "/repo/notes", moved: false });
  expect(workdirOf("Bash", { command: "cd wt && ls" }, root)).toEqual({ dir: "/repo/wt", moved: true });
  expect(workdirOf("bash", { command: "cd wt" }, root)).toEqual({ dir: "/repo/wt", moved: true });
  expect(workdirOf("Bash", { command: "git status" }, root)).toBeUndefined();
  expect(workdirOf("Read", { file_path: "/repo/.worktrees/x/a.ts" }, root)).toBeUndefined();
  expect(workdirOf("Grep", { path: "/repo/.worktrees/x" }, root)).toBeUndefined();
  expect(workdirOf("Write", {}, root)).toBeUndefined();
  expect(workdirOf("Bash", null, root)).toBeUndefined();
});

test("a native CLI's reported directories are recorded once per move, latest first, and survive a restart", async () => {
  const ledger = new Ledger(":memory:"), sessionId = ledger.createSession();
  const reported: string[][] = [];
  const adapter: Adapter = {
    async run(t: Attempt) {
      for (const dir of reported.shift() ?? []) t.nativeTools?.workdir?.(dir);
      return { outcome: "end", session: "s" };
    },
  };
  const loop = () => new AgentLoop({
    ledger, sessionId, owner: user, broker: new CapabilityBroker(), agent: { kind: "agent", id: "worker" },
    provider: new AutoEngine({
      owner: user.id, cwd: "/repo", route: { preferred: "claude" },
      pool: { accounts: async () => [{ name: "personal", provider: "claude", tags: [] }], limits: () => undefined, record() {} },
      adapters: { claude: speaking(adapter), codex: speaking(adapter) },
    }),
    nativeTools: () => true,
    workspaces: new WorkspaceManager("none", async () => { throw Error("unexpected LM execution"); }),
    tools: [],
  });
  const first = loop();
  expect(first.workedDirs()).toEqual([]);
  reported.push(["/repo/.worktrees/x", "/repo/.worktrees/x", "/tmp/scratch", "relative/ignored"], ["/repo/.worktrees/x"]);
  await first.runTurn(user, "make a worktree");
  expect(first.workedDirs()).toEqual(["/tmp/scratch", "/repo/.worktrees/x"]);
  await first.runTurn(user, "back to it");
  expect(first.workedDirs()).toEqual(["/repo/.worktrees/x", "/tmp/scratch"]);
  const recorded = ledger.events(sessionId).filter((e) => e.kind === "ext.workdir");
  expect(recorded.map((e) => e.payload)).toEqual([{ dir: "/repo/.worktrees/x" }, { dir: "/tmp/scratch" }, { dir: "/repo/.worktrees/x" }]);
  expect(recorded.every((e) => e.author.kind === "agent" && e.author.id === "worker")).toBe(true);
  // A restarted host builds a new loop on the same ledger.
  expect(loop().workedDirs()).toEqual(["/repo/.worktrees/x", "/tmp/scratch"]);
  ledger.close();
});

test("LM's own bash and file tools record where they worked, from the host directory, only when they succeed", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "lm-workdir-")));
  mkdirSync(join(dir, ".worktrees", "x"), { recursive: true });
  const ledger = new Ledger(":memory:"), sessionId = ledger.createSession();
  const broker = new CapabilityBroker();
  const provider = new FakeProvider([
    FakeProvider.toolCall("c1", "bash", { command: "cd .worktrees/missing && pwd" }),
    FakeProvider.toolCall("c2", "bash", { command: "cd .worktrees/x && pwd" }),
    FakeProvider.toolCall("c3", "read", { path: "README.md" }),
    FakeProvider.toolCall("c4", "write", { path: "notes/today.md", content: "hi" }),
    FakeProvider.text("done"),
  ]);
  const make = (hostDir?: string) => new AgentLoop({
    ledger, sessionId, provider, broker, tools: coreTools(), agent: { kind: "agent", id: "main" },
    workspaces: new WorkspaceManager("lazy", async () => new LocalWorkspace(dir)),
    ...(hostDir ? { hostDir } : {}),
  });
  const loop = make(dir);
  await loop.runTurn(user, "work");
  expect(loop.workedDirs()).toEqual([join(dir, "notes"), join(dir, ".worktrees", "x")]);

  // Without a host directory nothing is recorded.
  const other = new Ledger(":memory:"), id = other.createSession();
  const plain = new AgentLoop({
    ledger: other, sessionId: id, broker, tools: coreTools(), agent: { kind: "agent", id: "main" },
    provider: new FakeProvider([FakeProvider.toolCall("c1", "bash", { command: "cd .worktrees/x && pwd" }), FakeProvider.text("ok")]),
    workspaces: new WorkspaceManager("lazy", async () => new LocalWorkspace(dir)),
  });
  await plain.runTurn(user, "work");
  expect(plain.workedDirs()).toEqual([]);
  expect(other.events(id).some((e) => e.kind === "ext.workdir")).toBe(false);
  ledger.close();
  other.close();
});

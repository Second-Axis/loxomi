// The branch a chat's agent works on (#139), read from HEAD without starting git: a branch, a linked
// worktree's own branch, a detached HEAD's short SHA, nothing outside a repository, and a change
// between two reads. Real git repositories in a temporary directory outside the checkout.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentLoop, CapabilityBroker, FakeProvider, Ledger, LocalWorkspace, WorkspaceManager, coreTools,
} from "@secondaxis/core";
import { HarnessServer } from "@secondaxis/server";
import { chatBranch, gitBranch } from "../src/gitBranch";

let root = "";
let repo = "";
const git = (cwd: string, ...args: string[]) => {
  const p = Bun.spawnSync(["git", "-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args],
    { stdout: "pipe", stderr: "pipe" });
  if (p.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${p.stderr.toString()}`);
  return p.stdout.toString().trim();
};

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "lm-git-branch-")));
  repo = join(root, "repo");
  mkdirSync(join(repo, "src", "deep"), { recursive: true });
  git(repo, "init", "-q", "-b", "dev");
  git(repo, "commit", "-q", "--allow-empty", "-m", "first");
});
afterAll(() => { if (root) rmSync(root, { recursive: true, force: true }); });

test("the main workspace gives its checked-out branch, also from a subdirectory", () => {
  expect(gitBranch(repo)).toBe("dev");
  expect(gitBranch(join(repo, "src", "deep"))).toBe("dev");
});

test("a side stream's linked worktree gives its own sa/st_ branch, not the main one", () => {
  const wt = join(root, "wt-st_abc");
  git(repo, "worktree", "add", "-q", "-b", "sa/st_abc", wt);
  expect(gitBranch(wt)).toBe("sa/st_abc");
  expect(gitBranch(repo)).toBe("dev");
});

test("a detached HEAD gives the short SHA", () => {
  const wt = join(root, "wt-detached");
  git(repo, "worktree", "add", "-q", "--detach", wt);
  expect(gitBranch(wt)).toBe(git(wt, "rev-parse", "--short=7", "HEAD"));
  expect(gitBranch(wt)).toMatch(/^[0-9a-f]{7}$/);
});

test("a directory outside any repository, or one that is gone, gives no branch", () => {
  const plain = join(root, "plain");
  mkdirSync(plain);
  expect(gitBranch(plain)).toBeNull();
  expect(gitBranch(join(root, "missing"))).toBeNull();
});

test("a branch change is picked up on the next read", () => {
  const live = join(root, "live");
  mkdirSync(live);
  git(live, "init", "-q", "-b", "dev");
  git(live, "commit", "-q", "--allow-empty", "-m", "first");
  expect(gitBranch(live)).toBe("dev");
  git(live, "checkout", "-q", "-b", "feature/pill");
  expect(gitBranch(live)).toBe("feature/pill");
  git(live, "checkout", "-q", "--detach");
  expect(gitBranch(live)).toBe(git(live, "rev-parse", "--short=7", "HEAD"));
  git(live, "checkout", "-q", "dev");
  expect(gitBranch(live)).toBe("dev");
});

test("a new repository with no commits yet gives the branch it will commit to", () => {
  const fresh = join(root, "fresh");
  mkdirSync(fresh);
  git(fresh, "init", "-q", "-b", "trunk");
  expect(gitBranch(fresh)).toBe("trunk");
});

// The host route the conversation header reads, wired the way buildServer wires it: streams get a
// real `git worktree add -b sa/<stream>` and every GET /session/:id reads the branches again.
test("GET /session/:id reports the real branch of the main chat and of a side stream's worktree", async () => {
  const work = join(root, "served");
  mkdirSync(work);
  git(work, "init", "-q", "-b", "dev");
  git(work, "commit", "-q", "--allow-empty", "-m", "first");
  const owner = { kind: "user", id: "owner", name: "owner" } as const;
  const server = new HarnessServer({
    owner, ledger: new Ledger(":memory:"), broker: new CapabilityBroker(), port: 0, hostname: "127.0.0.1",
    makeLoop: (sessionId, ledger, broker, onApprovalNeeded, _roster, o) => new AgentLoop({
      ledger, provider: new FakeProvider([]), tools: coreTools(), broker, sessionId, onApprovalNeeded,
      agent: { kind: "agent", id: "main" },
      workspaces: new WorkspaceManager("lazy", async () => new LocalWorkspace(o?.workspaceDir ?? work)),
    }),
    createStreamWorkspace: async (sessionId, streamId) => {
      const dir = join(root, `${sessionId.slice(0, 8)}-${streamId}`);
      git(work, "worktree", "add", "-q", "-b", `sa/${streamId}`, dir);
      return { dir };
    },
    workspaceBranch: (_sessionId, dir) => gitBranch(dir ?? work),
  });
  const { url } = server.start();
  try {
    const call = (path: string, body?: unknown) => fetch(url + path, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${server.ownerToken}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }).then(r => r.json() as Promise<Record<string, unknown>>);
    const { sessionId } = await call("/session", {}) as { sessionId: string };
    const { streamId } = await call(`/session/${sessionId}/branch`, { task: "tidy the header" }) as { streamId: string };
    const info = () => call(`/session/${sessionId}`) as Promise<{
      branch: string | null; streams: Array<{ streamId: string; task: string; branch: string | null }>;
    }>;

    expect(streamId).toMatch(/^st_/);
    const first = await info();
    expect(first.branch).toBe("dev");
    expect(first.streams).toEqual([expect.objectContaining({ streamId, task: "tidy the header", branch: `sa/${streamId}` })]);

    git(work, "checkout", "-q", "-b", "release");
    expect((await info()).branch).toBe("release");
    git(work, "checkout", "-q", "--detach");
    expect((await info()).branch).toBe(git(work, "rev-parse", "--short=7", "HEAD"));
  } finally {
    server.stop();
  }
});

test("GET /session/:id reports no branch for a workspace that is not a repository", async () => {
  const plain = join(root, "served-plain");
  mkdirSync(plain);
  const server = new HarnessServer({
    owner: { kind: "user", id: "owner", name: "owner" }, ledger: new Ledger(":memory:"), broker: new CapabilityBroker(),
    port: 0, hostname: "127.0.0.1",
    makeLoop: (sessionId, ledger, broker, onApprovalNeeded) => new AgentLoop({
      ledger, provider: new FakeProvider([]), tools: coreTools(), broker, sessionId, onApprovalNeeded,
      agent: { kind: "agent", id: "main" }, workspaces: new WorkspaceManager("lazy", async () => new LocalWorkspace(plain)),
    }),
    workspaceBranch: (_sessionId, dir) => gitBranch(dir ?? plain),
  });
  const { url } = server.start();
  try {
    const headers = { authorization: `Bearer ${server.ownerToken}`, "content-type": "application/json" };
    const { sessionId } = await (await fetch(url + "/session", { method: "POST", headers, body: "{}" })).json() as { sessionId: string };
    const info = await (await fetch(url + "/session/" + sessionId, { headers })).json() as { branch?: string | null };
    expect(Object.hasOwn(info, "branch")).toBe(true);
    expect(info.branch).toBeNull();
  } finally {
    server.stop();
  }
});

// #178: a worker makes its own worktree with bash and works there; the header follows it.
test("a chat's branch is that of the latest directory its agent worked in that is still a checkout, else its workspace", () => {
  const base = join(root, "chat-branch");
  mkdirSync(base);
  git(base, "init", "-q", "-b", "dev");
  git(base, "commit", "-q", "--allow-empty", "-m", "first");
  const wt = join(base, ".worktrees", "agent-x");
  git(base, "worktree", "add", "-q", "-b", "agent/x", wt);
  const scratch = join(root, "scratch-outside");
  mkdirSync(scratch);
  expect(chatBranch([], base)).toBe("dev");
  expect(chatBranch([join(wt, "src", "not-yet")], base)).toBe("dev"); // a folder that doesn't exist yet
  mkdirSync(join(wt, "src"));
  expect(chatBranch([join(wt, "src")], base)).toBe("agent/x");
  expect(chatBranch([scratch, wt], base)).toBe("agent/x");
  expect(chatBranch([base, wt], base)).toBe("dev");
  git(base, "worktree", "remove", "--force", wt);
  expect(chatBranch([wt], base)).toBe("dev");
  expect(chatBranch([scratch], scratch)).toBeNull();
});

test("GET /session/:id follows a worktree the chat's agent made with bash, and a stream's agent stays on its own", async () => {
  const work = join(root, "served-worker");
  mkdirSync(work);
  git(work, "init", "-q", "-b", "dev");
  git(work, "commit", "-q", "--allow-empty", "-m", "first");
  writeFileSync(join(work, ".gitignore"), ".worktrees/\n");
  const owner = { kind: "user", id: "owner", name: "owner" } as const;
  const scripts: Record<string, ConstructorParameters<typeof FakeProvider>[0]> = {
    main: [
      FakeProvider.toolCall("c1", "bash", { command: "git -c user.name=t -c user.email=t@example.invalid worktree add -q -b agent/x .worktrees/agent-x && cd .worktrees/agent-x && git status --short" }),
      FakeProvider.toolCall("c2", "read", { path: "README.md" }),
      FakeProvider.text("made it"),
    ],
  };
  const server = new HarnessServer({
    owner, ledger: new Ledger(":memory:"), broker: new CapabilityBroker(), port: 0, hostname: "127.0.0.1",
    makeLoop: (sessionId, ledger, broker, onApprovalNeeded, _roster, o) => new AgentLoop({
      ledger, provider: new FakeProvider(scripts[o?.streamId ?? "main"] ?? []), tools: coreTools(), broker, sessionId, onApprovalNeeded,
      agent: { kind: "agent", id: "main" }, hostDir: o?.workspaceDir ?? work,
      workspaces: new WorkspaceManager("lazy", async () => new LocalWorkspace(o?.workspaceDir ?? work)),
    }),
    createStreamWorkspace: async (sessionId, streamId) => {
      const dir = join(root, `${sessionId.slice(0, 8)}-${streamId}`);
      git(work, "worktree", "add", "-q", "-b", `sa/${streamId}`, dir);
      return { dir };
    },
    workspaceBranch: (_sessionId, dir, worked = []) => chatBranch(worked, dir ?? work),
  });
  const { url } = server.start();
  try {
    const call = (path: string, body?: unknown) => fetch(url + path, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${server.ownerToken}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }).then(r => r.json() as Promise<Record<string, unknown>>);
    const { sessionId } = await call("/session", {}) as { sessionId: string };
    const info = () => call(`/session/${sessionId}`) as Promise<{ branch: string | null; streams: Array<{ streamId: string; branch: string | null }> }>;
    expect((await info()).branch).toBe("dev");
    await call(`/session/${sessionId}/message`, { text: "make your own worktree" });
    const deadline = Date.now() + 10_000;
    while ((await info()).branch !== "agent/x" && Date.now() < deadline) await Bun.sleep(50);
    expect((await info()).branch).toBe("agent/x");
    expect(git(join(work, ".worktrees", "agent-x"), "branch", "--show-current")).toBe("agent/x");

    const { streamId } = await call(`/session/${sessionId}/branch`, { task: "side work" }) as { streamId: string };
    const both = await info();
    expect(both.branch).toBe("agent/x");
    expect(both.streams).toEqual([expect.objectContaining({ streamId, branch: `sa/${streamId}` })]);
  } finally {
    server.stop();
  }
});

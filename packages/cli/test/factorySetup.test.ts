import { afterEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentLoop, AutoEngine, CapabilityBroker, DEFAULT_SUBJECTS, FactoryRuntime, HashEmbedder, Ledger, loadFactory, MemoryStore, type Account, type Adapter, type Attempt, type Namespace, type Pool, type Principal } from "@secondaxis/core";
import { HarnessServer } from "@secondaxis/server";
import { ensureFactory, factoryCommand, repickModels } from "../src/factoryInit";
import { workspaceId } from "../src/agentStore";
import { multiplayerMemoryWiring, projectOf } from "../src/memoryWiring";
import { digestSessions } from "../src/pastSessions";
import { localPermissions, selection } from "../src/engines";
import { prepareHost } from "../src/agentCommand";
import { Accounts } from "../src/accounts";
import { modelChoice, modelRoute, switchable } from "../src/models";
import { useCatalog } from "../src/modelCatalog";
import { loadDeveloperPolicy } from "../src/policyImport";
import { Roles } from "../src/roles";
import { opensWakes } from "./opensWakes";
import { turnTask } from "./turnTask";

const owner: Principal = { kind: "user", id: "owner" };
const cleanup: (() => void)[] = [];
afterEach(() => { for (const f of cleanup.splice(0).reverse()) f(); });
const H = 3_600_000, T0 = 1_800_000_000_000;

type Call = (tool: string, input?: object) => Promise<any>;
type Script = (agent: string, t: Attempt, call: Call) => Promise<string | void>;

async function host(script: Script, o: { home?: string; clock?: { now: number }; parallelWorkers?: number; setup?: boolean;
  accounts?: () => Promise<Account[]> } = {}) {
  const home = o.home ?? mkdtempSync(join(tmpdir(), "lm-setup-")), cwd = join(home, "project");
  mkdirSync(cwd, { recursive: true });
  if (!existsSync(join(home, "agents", workspaceId(cwd), "factory")))
    await factoryCommand(["init", "--all", "opus"], undefined, () => {}, { root: home, cwd });
  const clock = o.clock ?? { now: T0 };
  const ledger = new Ledger(join(home, "ledger.db"));
  const roles = new Roles(ledger, cwd, home, undefined, { now: () => clock.now, setup: o.setup ?? true, nativeTools: true, parallelWorkers: o.parallelWorkers ?? 8,
    ...(o.accounts ? { accounts: o.accounts } : {}) });
  const runs: { agent: string; prompt: string; native: boolean; noEdits: boolean; tools: string[]; effort: string | undefined; model?: string }[] = [];
  const asked: string[] = [];
  const pool: Pool = { async accounts() { return [{ provider: "claude", name: "max", tags: [] }]; }, limits() { return undefined; }, record() {} };
  const server = new HarnessServer({
    ledger, owner, broker: new CapabilityBroker(), agents: roles, ownerTurnsOnly: true,
    makeLoop(sessionId, l, broker, awaitApproval) {
      const role = roles.forSession(sessionId)!;
      const adapter: Adapter = { async run(t) {
        runs.push({ agent: role.name, prompt: t.prompt, native: !!t.nativeTools, noEdits: !!t.nativeTools?.noEdits, tools: t.tools.map((x) => x.name), effort: t.effort,
          ...(role.model ? { model: role.model } : {}) });
        const call: Call = async (tool, input = {}) => {
          const output = await t.call({ id: crypto.randomUUID(), tool, input });
          if (/^(denied|error)/i.test(output)) throw new Error(output);
          return JSON.parse(output);
        };
        t.text((await script(role.name, t, call)) ?? "done");
        return { outcome: "end" };
      } };
      const engine = new AutoEngine({ owner: owner.id, cwd, scope: role.name, accepts: role.accepts,
        route: { preferred: "claude" }, adapters: { claude: opensWakes(adapter), codex: opensWakes(adapter) }, pool });
      return new AgentLoop({ ledger: l, sessionId, provider: engine, broker, agent: { kind: "agent", id: role.name },
        tools: role.tools, roleInstructions: role.instructions, turnPolicy: role.turnPolicy, turnFacts: role.turnFacts, factoryAgent: true,
        ...(role.effort ? { effortDefault: role.effort } : {}),
        // As main.ts wires it: a scheduled check of the owner's gets the coding tools too.
        nativeTools: (who) => who.kind === "user" || role.delegatedRequest(who) !== undefined || !!role.factoryPeer?.(who),
        ...(role.watches ? { nativeNoEdits: true } : {}),
        ...localPermissions(owner.id, cwd, loadDeveloperPolicy(cwd, owner.id, home), l, sessionId, undefined, role),
        onApprovalNeeded: (id) => { asked.push(role.name + " " + id); return awaitApproval(id); } });
    },
  });
  server.start();
  roles.bind(server, 0, false);
  let closed = false;
  const close = () => { if (closed) return; closed = true; roles.stop(); server.stop(); ledger.close(); };
  cleanup.push(() => { close(); rmSync(home, { recursive: true, force: true }); });
  const idle = async () => {
    for (let i = 0; i < 1000; i++) {
      const jobs = roles.manage("list_agents", {}) as { running: boolean; queued: number; paused: boolean }[];
      if (jobs.every((j) => !j.running && (!j.queued || j.paused))) return;
      await Bun.sleep(5);
    }
    throw new Error("still busy");
  };
  const tick = async (ms = 0) => { clock.now += ms; roles.tick(clock.now); await idle(); };
  return { home, cwd, roles, server, runs, asked, clock, idle, tick, close, queue: () => roles.taskHost()!.queue };
}
const names = (roles: Roles) => roles.factoryAgents().map((a) => a.name).sort();
const watcher = (id: string, more: object = {}) => ({ id, name: id, instructions: "Look at " + id + ".", role: "watcher",
  monitors: [{ reason: "Check " + id, every: "1d" }], ...more });

test("the first start gives setup one task and a review schedule, and a restart does not repeat it", async () => {
  const h = await host(async (agent, t, call) => {
    if (agent !== "setup") return;
    const id = turnTask(t);
    await call("factory_task_update", { task: id, status: "done", result: "No standing agents needed." });
  });
  await h.idle();
  expect(names(h.roles)).toEqual(["orchestrator", "setup"]);
  expect(h.runs.map((r) => r.agent)).toEqual(["setup"]);
  expect(h.runs[0]).toMatchObject({ native: true, noEdits: false, effort: "max" });
  expect(h.runs[0]!.tools).toEqual(expect.arrayContaining(["past_sessions", "factory_team", "factory_spawn", "factory_retire", "factory_report", "monitors"]));
  const all = h.queue().list({ scope: "all" });
  expect(all.map((t) => [t.title, t.assignee, t.status])).toEqual([["Set up the agents this project needs", "setup", "done"]]);
  h.close();
  const again = await host(async () => {}, { home: h.home, clock: h.clock });
  await again.tick(H);
  expect(again.runs).toEqual([]);
  await again.tick(14 * 24 * H);
  expect(again.runs.map((r) => r.agent)).toEqual(["setup"]);
  expect(again.runs[0]!.prompt).toContain("Review the team");
  expect(again.asked).toEqual([]);
});

test("an agent is created with its schedule in one step, checks at once, and a repeated problem stays one task", async () => {
  let sees = "p95 is 900 ms, normal is 200 ms", urgency = "normal";
  const seen: string[] = [];
  let outdated = "", told = "";
  const h = await host(async (agent, t, call) => {
    if (agent === "setup" && outdated) return void (told = t.prompt);
    if (agent === "setup") {
      expect((await call("factory_spawn", watcher("latency-watch"))).monitors).toEqual(["Every day: Check latency-watch"]);
      return;
    }
    if (agent === "latency-watch") {
      if (outdated) return void await call("factory_send", { to: "setup", kind: "message", text: outdated, request: "outdated" });
      if (!sees) return "p95 200 ms, normal";
      const r = await call("factory_report", { key: "slow-checkout", title: "Bring checkout latency back to normal", text: sees, urgency });
      seen.push(r.status);
      return "Looked at the last day.\n\np95 900 ms";
    }
  });
  await h.idle();
  await h.tick();
  const [first] = h.runs.filter((r) => r.agent === "latency-watch");
  // A check has the coding tools to look with, no editing tools, and none of the rules for handing out work.
  expect(first).toMatchObject({ native: true, noEdits: true, effort: "high" });
  expect(first!.tools).not.toContain("factory_spawn");
  const find = () => h.queue().list({ scope: "all" }).filter((t) => t.tags.includes("finding"));
  expect(find().map((t) => [t.title, t.assignee, t.status])).toEqual([["Bring checkout latency back to normal", "orchestrator", "queued"]]);
  const woken = () => h.runs.filter((r) => r.agent === "orchestrator").length;
  expect(woken()).toBe(1);

  await h.tick(24 * H);
  expect(seen).toEqual(["new", "seen again"]);
  expect(find()).toHaveLength(1);
  expect(woken()).toBe(1);
  const second = h.runs.filter((r) => r.agent === "latency-watch")[1]!;
  // It starts clean and still knows how its last check ended.
  expect(second.prompt).toContain("How your last checks ended:");
  expect(second.prompt).toContain("p95 900 ms");
  expect(second.prompt).not.toContain("Looked at the last day");
  // It closes no job, so LM asks here whether its instructions still fit. The agent that wrote them hears it.
  expect(second.prompt).toContain("do your instructions still fit what you found? If something in them is out of date or wrong, tell setup, who looks after them,");

  urgency = "urgent";
  await h.tick(24 * H);
  expect(seen.at(-1)).toBe("more urgent");
  expect(find()[0]!.urgency).toBe("urgent");
  expect(woken()).toBe(2);

  // Fixed, then back: a new task that points to the old one.
  h.queue().update(owner, find()[0]!.id, { status: "done", result: "Fixed." });
  await h.tick(24 * H);
  expect(seen.at(-1)).toBe("back after a fix");
  expect(find()).toHaveLength(2);
  // Dismissed: the agent hears the reason and nothing new is created.
  h.queue().update(owner, find().find((t) => t.status === "queued")!.id, { status: "cancelled", result: "Expected during the sale." });
  await h.tick(24 * H);
  expect(seen.at(-1)).toBe("dismissed");
  expect(find()).toHaveLength(2);

  outdated = "Your text says 200 ms is normal. Since the move it is 90 ms.";
  await h.tick(24 * H);
  expect(told).toContain('"from":"latency-watch"');
  expect(h.queue().list({ scope: "all" }).some((t) => h.queue().detail(t.id).request.text.includes(outdated))).toBe(true);
  expect(h.asked).toEqual([]);
});

test("a retired agent stops for good and its id is not used again", async () => {
  const h = await host(async (agent, t, call) => {
    if (agent !== "setup") return;
    if (!t.prompt.includes("Review the team")) return void await call("factory_spawn", watcher("old-job"));
    expect((await call("factory_team")).agents.map((a: any) => [a.id, a.reportsTo, a.checks.length])).toEqual([["old-job", "orchestrator", 1]]);
    await expect(call("factory_retire", { id: "orchestrator", reason: "no" })).rejects.toThrow("Only an agent created");
    await call("factory_retire", { id: "old-job", reason: "The job it watched is gone." });
    await expect(call("factory_spawn", watcher("old-job"))).rejects.toThrow("Choose another");
  });
  await h.idle();
  await h.tick();
  expect(names(h.roles)).toEqual(["old-job", "orchestrator", "setup"]);
  await h.tick(14 * 24 * H);
  await h.idle();
  expect(names(h.roles)).toEqual(["orchestrator", "setup"]);
  const before = h.runs.length;
  await h.tick(5 * 24 * H);
  expect(h.runs.slice(before)).toEqual([]);
  h.close();
  const again = await host(async () => {}, { home: h.home, clock: h.clock });
  expect(names(again.roles)).toEqual(["orchestrator", "setup"]);
});

test("many agents can exist, and only a few check at the same time", async () => {
  let now = 0, most = 0;
  const h = await host(async (agent, _t, call) => {
    if (agent === "setup") { for (let i = 0; i < 50; i++) await call("factory_spawn", watcher("watch-" + i)); return; }
    now++; most = Math.max(most, now);
    await Bun.sleep(3);
    now--;
  });
  await h.idle();
  expect(names(h.roles)).toHaveLength(52);
  for (let i = 0; i < 60 && new Set(h.runs.map((r) => r.agent)).size < 51; i++) await h.tick(5000);
  // Each one had its first check, exactly once.
  expect(h.runs.filter((r) => r.agent.startsWith("watch-"))).toHaveLength(50);
  expect(most).toBeLessThanOrEqual(4);
}, 60_000);

test("a watcher needs a schedule, a bad schedule creates nothing, and a watcher gets no jobs", async () => {
  const errors: string[] = [];
  const h = await host(async (agent, _t, call) => {
    if (agent !== "setup") return;
    for (const bad of [watcher("a", { monitors: [] }), watcher("b", { monitors: [{ reason: "x", every: "0m" }] }), watcher("c", { role: "coordinator" })])
      await call("factory_spawn", bad).catch((e) => errors.push(e.message));
    await call("factory_spawn", watcher("quiet"));
  });
  await h.idle();
  expect(errors.map((e) => /needs monitors|between every minute|Choose a role/.exec(e)?.[0])).toEqual(["needs monitors", "between every minute", "Choose a role"]);
  expect(names(h.roles)).toEqual(["orchestrator", "quiet", "setup"]);
  expect(h.queue().list({ scope: "all" })).toHaveLength(1);
});

test("a reported problem nobody works on goes back to the orchestrator until it decides", async () => {
  const heard: string[] = [];
  const h = await host(async (agent, t, call) => {
    if (agent === "setup") return void await call("factory_spawn", watcher("backups"));
    if (agent === "backups") return void await call("factory_report", { key: "backup-missing", title: "Get last night's backup made", text: "No file for today." });
    heard.push([...t.prompt.matchAll(/"reason":"([^"]+)"/g)].at(-1)?.[1] ?? "");
    // The first time it forgets. The second time it decides.
    if (heard.length === 2) await call("factory_task_update", { task: h.queue().list({ tag: "finding" })[0]!.id, status: "cancelled", result: "Backups moved to another system." });
  }, { clock: { now: Date.now() } });
  await h.idle();
  await h.tick();
  expect(heard).toEqual(["assigned"]);
  for (let i = 0; i < 4; i++) await h.tick(31_000);
  expect(heard).toHaveLength(1);
  for (let i = 0; i < 3; i++) await h.tick(31_000);
  expect(heard).toEqual(["assigned", "stuck"]);
  for (let i = 0; i < 30; i++) await h.tick(31_000);
  expect(heard).toHaveLength(2);
});

test("while the owner pauses the orchestrator, agents keep watching and nobody is sent to fix anything", async () => {
  const script = async (agent: string, _t: any, call: any) => {
    if (agent === "setup") return void await call("factory_spawn", watcher("backups"));
    if (agent === "backups") return void await call("factory_report", { key: "backup-missing", title: "Get last night's backup made", text: "No file for today." });
  };
  const clock = { now: Date.now() };
  const h = await host(script, { clock });
  h.roles.manage("configure_agent", { name: "orchestrator", paused: true });
  await h.idle();
  for (let i = 0; i < 20; i++) await h.tick(31_000);
  expect(new Set(h.runs.map((r) => r.agent))).toEqual(new Set(["setup", "backups"]));
  expect(h.queue().list({ tag: "finding" }).map((t) => t.title)).toEqual(["Get last night's backup made"]);
  h.close();
  const again = await host(script, { home: h.home, clock });
  for (let i = 0; i < 200; i++) await again.tick(31_000);
  const waiting = (again.roles.manage("list_agents", {}) as { name: string; queued: number }[]).find((a) => a.name === "orchestrator")!.queued;
  expect(waiting).toBeLessThanOrEqual(2);
  expect(again.runs.map((r) => r.agent)).not.toContain("orchestrator");
  again.roles.manage("configure_agent", { name: "orchestrator", paused: false });
  await again.idle();
  expect(again.runs.map((r) => r.agent)).toContain("orchestrator");
});

test("a finding passed to a worker that stops, or from an agent that is gone, still comes back to the orchestrator", async () => {
  const heard: string[] = [];
  const h = await host(async (agent, t, call) => {
    if (agent === "setup") return void await call("factory_spawn", watcher("backups"));
    if (agent === "backups") return void await call("factory_report", { key: "backup-missing", title: "Get last night's backup made", text: "No file for today." });
    if (agent !== "orchestrator") return; // The worker ends its turn without a result.
    const id = h.queue().list({ tag: "finding" })[0]!.id;
    heard.push([...t.prompt.matchAll(/"reason":"([^"]+)"/g)].at(-1)?.[1] ?? "");
    if (heard.length === 1) {
      await call("factory_spawn", { id: "helper", name: "Helper", instructions: "Help." });
      await call("factory_task_update", { task: id, assignee: "helper" });
      // Its own turn, which reported this, may still be ending.
      for (let i = 0; ; i++) try { await call("factory_retire", { id: "backups", reason: "Not needed." }); break; }
        catch (e) { if (i > 200 || !/working right now/.test(String(e))) throw e; await Bun.sleep(5); }
    } else await call("factory_task_update", { task: id, status: "cancelled", result: "Handled." });
  }, { clock: { now: Date.now() } });
  await h.idle();
  await h.tick();
  for (let i = 0; i < 12; i++) await h.tick(31_000);
  expect(names(h.roles)).toEqual(["helper", "orchestrator", "setup"]);
  expect(heard).toEqual(["assigned", "stuck"]);
  expect(h.queue().list({ scope: "all", tag: "finding" }).map((t) => t.status)).toEqual(["cancelled"]);
});

test("without the setup option nothing starts by itself", async () => {
  const h = await host(async () => {}, { setup: false });
  await h.tick(15 * 24 * H);
  expect(h.runs).toEqual([]);
});

test("the first start creates a team the connected accounts can run, once", async () => {
  const root = mkdtempSync(join(tmpdir(), "lm-ensure-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "project"), dir = join(root, "agents", workspaceId(cwd), "factory");
  mkdirSync(join(root, "accounts"), { recursive: true });
  writeFileSync(join(root, "accounts", "mine.json"), JSON.stringify({ name: "mine", provider: "codex", tags: [] }));
  fakeCodex(root, false);
  expect(await ensureFactory({ root, cwd }, () => {})).toBe(true);
  const team = loadFactory(dir);
  expect([...team.agents.values()].map((a) => [a.id, a.model])).toEqual([["orchestrator", "gpt-6.3-astra"], ["setup", "gpt-6.3-astra"]]);
  expect(team.defaultModel).toBe("gpt-6.3-astra");
  expect(await ensureFactory({ root, cwd }, () => {})).toBe(false);
  // A workspace with agents from before keeps them.
  const other = join(root, "other");
  mkdirSync(join(root, "agents", workspaceId(other)), { recursive: true });
  writeFileSync(join(root, "agents", workspaceId(other), "agents.db"), "");
  expect(await ensureFactory({ root, cwd: other }, () => {})).toBe(false);
});

/** A fresh workspace with both a Claude and a Codex account connected. */
function bothAccounts(prefix: string) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "accounts"), { recursive: true });
  for (const [name, provider] of [["max", "claude"], ["pro", "codex"]])
    writeFileSync(join(root, "accounts", name + ".json"), JSON.stringify({ name, provider, tags: [] }));
  fakeCodex(root, false);
  return { root, cwd: join(root, "project") };
}

/** A fake Codex CLI where the host looks for one first (Accounts.codexBinary). `codex login status` answers
 *  as a ChatGPT login (the existing Codex login, codex-local) or as none. No real Codex runs. */
function fakeCodex(root: string, loggedIn: boolean) {
  const bin = join(root, "runtime", "node_modules", ".bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "codex"), '#!/bin/sh\n[ "$1 $2" = "login status" ] || exit 2\n' +
    (loggedIn ? "echo 'Logged in using ChatGPT'\n" : "echo 'Not logged in' >&2\nexit 1\n"), { mode: 0o755 });
}
/** A fake Sign in with Claude login: a record in the shape the sign-in store lists, sealed with nothing real. */
function fakeSignin(root: string, id = "signin-0123456789abcdef") {
  mkdirSync(join(root, "claude-signins"), { recursive: true, mode: 0o700 });
  const now = Date.now(), at = new Date(now).toISOString();
  writeFileSync(join(root, "claude-signins", id + ".json"), JSON.stringify({ version: 1, id, label: "Fake", email: null, accountUuid: null,
    scopes: [], createdAt: at, refreshedAt: at, obtainedAt: now, expiresAt: now + 30 * 24 * H, state: "ok", sealed: "not-a-real-token" }), { mode: 0o600 });
}
const models = (dir: string) => { const team = loadFactory(dir); return [...[...team.agents.values()].map((a) => a.id + "=" + a.model), "workers=" + team.defaultModel]; };
async function until(check: () => boolean) {
  for (let i = 0; i < 400 && !check(); i++) await Bun.sleep(5);
  expect(check()).toBe(true);
}

test("a host limited to one provider creates a team that provider runs, with both kinds of account connected", async () => {
  for (const [mode, model] of [["claude", "claude-opus-5-6"], ["codex", "gpt-6.3-astra"]] as const) {
    const { root, cwd } = bothAccounts("lm-mode-");
    expect(await ensureFactory({ root, cwd }, () => {}, mode)).toBe(true);
    const team = loadFactory(join(root, "agents", workspaceId(cwd), "factory"));
    expect([...team.agents.values()].map((a) => [a.id, a.model])).toEqual([["orchestrator", model], ["setup", model]]);
    expect(team.defaultModel).toBe(model);
  }
  // Without a mode, both kinds of account keep the template's mix.
  const { root, cwd } = bothAccounts("lm-mode-");
  expect(await ensureFactory({ root, cwd }, () => {})).toBe(true);
  expect([...loadFactory(join(root, "agents", workspaceId(cwd), "factory")).agents.values()].map((a) => a.model))
    .toEqual(["gpt-6.3-astra", "claude-opus-5-6"]);
});

test("a host whose engines list an older catalog still creates its team on Opus 5.6, and a typed model stays checked", async () => {
  // Claude Code 2.1.346 lists Opus 5.5 as its newest Opus. This Codex catalog predates gpt-6.3-astra.
  useCatalog({
    claude: ["claude-opus-5-5", "claude-fable-5-2", "claude-sonnet-5-5", "claude-haiku-5-5"].map((id) => ({ provider: "claude" as const, id, name: id })),
    codex: [{ provider: "codex", id: "gpt-6.2-astra", name: "GPT-6.2-Astra" }],
  });
  try {
    for (const mode of ["claude", undefined] as const) {
      const { root, cwd } = bothAccounts("lm-old-catalog-");
      expect(await ensureFactory({ root, cwd }, () => {}, mode)).toBe(true);
      const team = loadFactory(join(root, "agents", workspaceId(cwd), "factory"));
      expect([...team.agents.values()].map((a) => a.model)).toEqual(mode ? ["claude-opus-5-6", "claude-opus-5-6"] : ["gpt-6.3-astra", "claude-opus-5-6"]);
      expect(team.defaultModel).toBe("claude-opus-5-6");
    }
    const { root, cwd } = bothAccounts("lm-old-catalog-");
    await expect(factoryCommand(["init", "--all", "claude-opus-9-9"], async () => "yes", () => {}, { root, cwd })).rejects.toThrow("Unknown model");
  } finally {
    useCatalog();
  }
});

test("lm agents start --mode claude gives the host it starts a team whose every first turn that host accepts", async () => {
  const { root, cwd } = bothAccounts("lm-start-mode-");
  // A bad option creates nothing.
  await expect(prepareHost(cwd, ["--mode", "legacy"], root)).rejects.toThrow("Choose claude or codex.");
  await expect(prepareHost(cwd, ["--mode", "claude", "--mode", "codex"], root)).rejects.toThrow("Specify --mode once");
  expect(existsSync(join(root, "agents", workspaceId(cwd), "factory"))).toBe(false);
  const argv = await prepareHost(cwd, ["--local-only", "--mode", "claude"], root);
  expect(argv.join(" ")).toContain("serve --agents --local-only --mode claude");
  // The route the started host derives from exactly these arguments (engines.ts selection, as in serve).
  const { route } = selection(argv, new Accounts(root));
  expect(route.only).toBe("claude");
  const team = loadFactory(join(root, "agents", workspaceId(cwd), "factory"));
  for (const model of [...[...team.agents.values()].map((a) => a.model), team.defaultModel])
    expect(() => modelRoute(route, modelChoice(model))).not.toThrow();
});

test("the first start counts every account the host runs: a Claude sign-in alone or the Codex login alone gives a one-provider team", async () => {
  for (const [only, model] of [["signin", "claude-opus-5-6"], ["codex-local", "gpt-6.3-astra"]] as const) {
    const root = mkdtempSync(join(tmpdir(), "lm-sources-"));
    cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const cwd = join(root, "project"), state = join(root, "agents", workspaceId(cwd));
    fakeCodex(root, only === "codex-local");
    if (only === "signin") fakeSignin(root);
    // Nothing was added with lm accounts.
    expect(new Accounts(root).list()).toEqual([]);
    expect(await ensureFactory({ root, cwd }, () => {})).toBe(true);
    expect(models(join(state, "factory"))).toEqual(["orchestrator=" + model, "setup=" + model, "workers=" + model]);
    expect(existsSync(join(state, "pending-models.json"))).toBe(false);
  }
});

test("lm agents start --tags counts only the accounts the started host may use", async () => {
  for (const [args, expected] of [[["--tags", "work"], ["claude-opus-5-6", "claude-opus-5-6"]], [[], ["gpt-6.3-astra", "claude-opus-5-6"]]] as const) {
    const root = mkdtempSync(join(tmpdir(), "lm-tags-"));
    cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const cwd = join(root, "project");
    mkdirSync(join(root, "accounts"), { recursive: true });
    writeFileSync(join(root, "accounts", "max.json"), JSON.stringify({ name: "max", provider: "claude", tags: ["work"] }));
    // The existing Codex login, tagged "local".
    fakeCodex(root, true);
    await prepareHost(cwd, ["--local-only", ...args], root);
    expect([...loadFactory(join(root, "agents", workspaceId(cwd), "factory")).agents.values()].map((a) => a.model)).toEqual([...expected]);
  }
});

test("a team made before any account takes the first accounts' models once, and keeps models someone changed", async () => {
  const fresh = async () => {
    const root = mkdtempSync(join(tmpdir(), "lm-repick-"));
    cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const cwd = join(root, "project"), state = join(root, "agents", workspaceId(cwd));
    expect(await ensureFactory({ root, cwd }, () => {}, undefined, async () => [])).toBe(true);
    return { state, dir: join(state, "factory"), marker: join(state, "pending-models.json") };
  };
  // No account: the template's models, marked as chosen without one.
  const a = await fresh();
  expect(models(a.dir)).toEqual(["orchestrator=gpt-6.3-astra", "setup=claude-opus-5-6", "workers=claude-opus-5-6"]);
  expect(repickModels(a.state, new Set())).toBeUndefined();
  expect(existsSync(a.marker)).toBe(true);
  // The first account is a Claude one: every agent and new workers run Opus 5.6.
  expect(repickModels(a.state, new Set(["claude"]))).toEqual({ models: { orchestrator: "claude-opus-5-6", setup: "claude-opus-5-6" }, defaultModel: "claude-opus-5-6" });
  expect(models(a.dir)).toEqual(["orchestrator=claude-opus-5-6", "setup=claude-opus-5-6", "workers=claude-opus-5-6"]);
  expect(existsSync(a.marker)).toBe(false);
  // Only once: a Codex account added later changes nothing.
  expect(repickModels(a.state, new Set(["codex"]))).toBeUndefined();
  expect(models(a.dir)).toEqual(["orchestrator=claude-opus-5-6", "setup=claude-opus-5-6", "workers=claude-opus-5-6"]);
  // Both kinds at once keep the template's mix.
  const b = await fresh();
  expect(repickModels(b.state, new Set(["claude", "codex"]))).toBeUndefined();
  expect(models(b.dir)).toEqual(["orchestrator=gpt-6.3-astra", "setup=claude-opus-5-6", "workers=claude-opus-5-6"]);
  expect(existsSync(b.marker)).toBe(false);
  // Models the owner changed stay.
  const c = await fresh();
  const file = join(c.dir, "agents", "orchestrator", "agent.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), model: "claude-opus-5-5" }));
  expect(repickModels(c.state, new Set(["codex"]))).toBeUndefined();
  expect(models(c.dir)).toEqual(["orchestrator=claude-opus-5-5", "setup=claude-opus-5-6", "workers=claude-opus-5-6"]);
  expect(existsSync(c.marker)).toBe(false);
});

test("before any account the setup task waits and says so, then starts by itself on the first account, on the models it runs", async () => {
  const home = mkdtempSync(join(tmpdir(), "lm-wait-")), cwd = join(home, "project");
  expect(await ensureFactory({ root: home, cwd }, () => {}, undefined, async () => [])).toBe(true);
  let accounts: Account[] = [], checks = 0;
  const h = await host(async (agent, t, call) => {
    if (agent !== "setup") return;
    const id = turnTask(t);
    await call("factory_task_update", { task: id, status: "done", result: "No standing agents needed." });
  }, { home, accounts: async () => { checks++; return accounts; } });
  const setup = () => h.queue().list({ scope: "all" })[0]!;
  await until(() => setup().status === "blocked");
  expect(setup().blocker).toBe("Waiting for an account.");
  // While there is none it looks again every 10 seconds, not at every tick, and nothing runs.
  await h.tick();
  await until(() => checks === 2);
  await h.tick(5_000);
  await h.tick(4_000);
  expect(checks).toBe(2);
  await h.tick(1_000);
  await until(() => checks === 3);
  expect(setup().status).toBe("blocked");
  expect(h.runs).toEqual([]);
  // The owner connects Codex. Nobody retries anything.
  accounts = [{ provider: "codex", name: "codex-local", tags: ["local"] }];
  await h.tick(10_000);
  await until(() => setup().status === "done");
  await h.idle();
  // The team was made before any account, so it now runs what that account runs, from the next turn on.
  expect(h.runs.map((r) => [r.agent, r.model])).toEqual([["setup", "gpt-6.3-astra"]]);
  expect(models(join(home, "agents", workspaceId(cwd), "factory"))).toEqual(["orchestrator=gpt-6.3-astra", "setup=gpt-6.3-astra", "workers=gpt-6.3-astra"]);
  expect(h.roles.forSession(h.roles.sessions.get("orchestrator")!)!.model).toBe("gpt-6.3-astra");
  const events = h.queue().detail(setup().id).activity.map((e) => [e.kind, e.actor.kind, e.text ?? e.to ?? null]);
  expect(events).toEqual([
    ["created", "user", "setup"],
    ["note", "system", "Waiting for an account. Connect one in Settings › Accounts, and this task starts by itself."],
    ["status", "system", "blocked"],
    ["note", "system", "An account is connected. This team was made before any account, so every agent and new worker now uses GPT-6.3-Astra, the model that account runs. Starting now."],
    ["status", "system", "queued"],
    ["result", "agent", "No standing agents needed."],
    ["status", "agent", "done"],
  ]);
});

test("a team whose models were changed keeps them: setup waits for an account its model runs on, and a failed first turn still blocks it", async () => {
  const home = mkdtempSync(join(tmpdir(), "lm-wait-kept-")), cwd = join(home, "project");
  expect(await ensureFactory({ root: home, cwd }, () => {}, undefined, async () => [])).toBe(true);
  const dir = join(home, "agents", workspaceId(cwd), "factory"), file = join(dir, "agents", "orchestrator", "agent.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), model: "claude-opus-5-5" }));
  let accounts: Account[] = [{ provider: "codex", name: "codex-local", tags: ["local"] }];
  const h = await host(async (agent) => { if (agent === "setup") throw new Error("The sign-in was refused."); }, { home, accounts: async () => accounts });
  const setup = () => h.queue().list({ scope: "all" })[0]!;
  await until(() => setup().status === "blocked");
  expect(setup().blocker).toBe("Waiting for an account that runs Claude Opus 5.6.");
  expect(models(dir)).toEqual(["orchestrator=claude-opus-5-5", "setup=claude-opus-5-6", "workers=claude-opus-5-6"]);
  accounts = [...accounts, { provider: "claude", name: "signin-0123456789abcdef", tags: ["fake"] }];
  await h.tick();
  await until(() => setup().blocker?.startsWith("The agent could not start on this") === true);
  expect(h.runs.map((r) => [r.agent, r.model])).toEqual([["setup", "claude-opus-5-6"]]);
  expect(models(dir)).toEqual(["orchestrator=claude-opus-5-5", "setup=claude-opus-5-6", "workers=claude-opus-5-6"]);
});

test("a host limited to one provider still refuses an explicit model of another provider", async () => {
  const { root, cwd } = bothAccounts("lm-pin-");
  // The owner pinned the orchestrator to Codex before the first start. The start keeps that team.
  await factoryCommand(["init", "--model", "orchestrator=astra-6.3", "--workers", "opus"], undefined, () => {}, { root, cwd });
  const argv = await prepareHost(cwd, ["--mode", "claude"], root);
  const team = loadFactory(join(root, "agents", workspaceId(cwd), "factory"));
  expect(team.agents.get("orchestrator")!.model).toBe("gpt-6.3-astra");
  const { route } = selection(argv, new Accounts(root));
  expect(() => modelRoute(route, modelChoice(team.agents.get("orchestrator")!.model))).toThrow("This host is restricted to claude.");
  // An owner's /model pin to Codex on this host is refused too, and nothing is recorded.
  const ledger = new Ledger(":memory:");
  cleanup.push(() => ledger.close());
  const sessionId = ledger.createSession();
  const engine = switchable("owner", (choice) => { modelRoute(route, choice); return { id: "test", run: async function* () {} } as never; });
  expect(() => engine.sessionModel!(ledger, sessionId, "astra-6.3")).toThrow("This host is restricted to claude.");
  expect(ledger.events(sessionId)).toHaveLength(0);
});

test("past sessions keep the owner's words and leave out tool output, other people, other projects and secrets", async () => {
  const root = mkdtempSync(join(tmpdir(), "lm-past-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "shop"), claude = join(root, "claude"), codex = join(root, "codex"), out = join(root, "out");
  mkdirSync(cwd);
  const git = (...a: string[]) => execFileSync("git", ["-C", cwd, ...a], { stdio: "ignore" });
  git("init", "-q");
  git("remote", "add", "origin", "git@github.com:acme/shop.git");
  const enc = (p: string) => p.replace(/[^a-zA-Z0-9]/g, "-");
  const claudeFile = (folder: string, name: string, rows: object[]) => {
    mkdirSync(join(claude, "projects", enc(folder)), { recursive: true });
    writeFileSync(join(claude, "projects", enc(folder), name), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  };
  const user = (content: unknown, more: object = {}) => ({ type: "user", cwd, gitBranch: "main", timestamp: "2026-12-01T10:00:00Z", message: { role: "user", content }, ...more });
  const reply = (...content: object[]) => ({ type: "assistant", cwd, timestamp: "2026-12-01T10:01:00Z", message: { role: "assistant", content } });
  claudeFile(cwd, "a.jsonl", [
    user("Why is checkout slow again? password=hunter2secret <system-reminder>host note</system-reminder>"),
    reply({ type: "tool_use", name: "Bash", input: { command: "cd app && tail -n 50 logs/checkout.log | grep slow" } }),
    user([{ type: "tool_result", content: "TOOL OUTPUT" }]),
    reply({ type: "text", text: "A missing index." }, { type: "tool_use", name: "Edit", input: { file_path: join(cwd, "db/schema.sql") } }),
    user("SUBAGENT PROMPT", { isSidechain: true }),
    user("PEER MESSAGE", { origin: { kind: "peer" } }),
    user("META", { isMeta: true }),
  ]);
  claudeFile(cwd, "agent.jsonl", [user("LM AGENT", { entrypoint: "sdk-cli", promptSource: "sdk" })]);
  // A sibling whose folder name starts the same.
  claudeFile(cwd + "-site", "b.jsonl", [user("OTHER PROJECT", { cwd: cwd + "-site" })]);
  mkdirSync(join(codex, "sessions", "2026"), { recursive: true });
  const codexFile = (name: string, meta: object, text: string) => writeFileSync(join(codex, "sessions", "2026", name), [
    { type: "session_meta", payload: { cwd: "/elsewhere/clone", source: "cli", ...meta } },
    { type: "event_msg", timestamp: "2026-12-02T09:00:00Z", payload: { type: "item_completed", item: { type: "UserMessage", content: [{ type: "text", text }] } } },
    { type: "event_msg", timestamp: "2026-12-02T09:01:00Z", payload: { type: "item_completed", item: { type: "AgentMessage", content: [{ type: "Text", text: "Done." }] } } },
  ].map((r) => JSON.stringify(r)).join("\n"));
  codexFile("same.jsonl", { git: { repository_url: "https://github.com/acme/shop" } }, "Check the nightly import");
  codexFile("review.jsonl", { git: { repository_url: "https://github.com/acme/shop" }, source: { subagent: "x" } }, "REVIEWER");
  codexFile("agent.jsonl", { cwd, originator: "loxomi", source: "vscode" }, "LM AGENT");
  codexFile("script.jsonl", { cwd, originator: "codex_exec", source: "exec" }, "SCRIPT");
  codexFile("other.jsonl", { git: { repository_url: "https://github.com/acme/blog" } }, "OTHER REPO");
  const r = await digestSessions(cwd, out, { claude, codex });
  expect(r).toMatchObject({ sessions: 2, messages: 2, from: "2026-12-01T10:00:00Z", to: "2026-12-02T09:00:00Z" });
  const text = ["index.md", "001.md", "002.md"].map((f) => readFileSync(join(out, f), "utf8")).join("\n");
  for (const kept of ["Why is checkout slow again?", "A missing index.", "tail -n 50 logs/checkout.log (1)", "db/schema.sql (1)", "Check the nightly import"]) expect(text).toContain(kept);
  for (const gone of ["hunter2", "host note", "TOOL OUTPUT", "SUBAGENT", "PEER", "META", "OTHER", "REVIEWER", "LM AGENT", "SCRIPT"]) expect(text).not.toContain(gone);
  expect(statSync(out).mode & 0o777).toBe(0o700);
  expect(statSync(join(out, "001.md")).mode & 0o777).toBe(0o600);
});

test("commands keep their options, and lose logins and texts in quotes", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "lm-past-"))); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "shop"), claude = join(root, "claude"), folder = join(claude, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
  mkdirSync(cwd); mkdirSync(folder, { recursive: true });
  const commands = ["cd app && bun run import --dry-run | head", "bun run e2e --zoom 200", "wc -l data/prices.csv", "aws logs tail /shop --since 1h", "git commit -m \"Discount for a customer\"",
    "deploy --api-key abc123 --region eu", "deploy --token=abc123 --all", "mysql -u root -phunter2 -p hunter2 shop", "curl -H \"X-Login: hunter2\" -s https://shop.example", "bun test --grep=\"adds a label\""];
  writeFileSync(join(folder, "a.jsonl"), [{ type: "user", cwd, timestamp: "2026-12-01T10:00:00Z", message: { content: "Try them" } },
    ...commands.map((command) => ({ type: "assistant", cwd, timestamp: "2026-12-01T10:01:00Z", message: { content: [{ type: "tool_use", name: "Bash", input: { command } }] } }))].map((r) => JSON.stringify(r)).join("\n"));
  await digestSessions(cwd, join(root, "out"), { claude, codex: join(root, "codex") });
  const line = readFileSync(join(root, "out", "001.md"), "utf8").split("\n").find((l) => l.startsWith("Commands run most: "))!;
  expect(line.slice(19).split(", ").sort()).toEqual(["aws logs tail /shop --since 1h (1)", "bun run e2e --zoom 200 (1)", "bun run import --dry-run (1)", "bun test --grep=… (1)", "curl … (1)",
    "deploy --all (1)", "deploy --region eu (1)", "git commit -m … (1)", "mysql shop (1)", "wc -l data/prices.csv (1)"]);
});

test("what agents save in one project stays out of the next, and its worktrees share it", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "lm-memory-")));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const shop = join(root, "shop"), tree = join(root, "shop-fix"), blog = join(root, "blog");
  mkdirSync(shop); mkdirSync(blog);
  const git = (...a: string[]) => execFileSync("git", ["-C", shop, "-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { stdio: "ignore" });
  git("init", "-q"); git("commit", "-q", "--allow-empty", "-m", "start"); git("worktree", "add", "-q", "--detach", tree);
  expect([projectOf(shop), projectOf(tree), projectOf(blog)]).toEqual([shop, shop, blog]);
  const store = new MemoryStore(":memory:", { embedder: new HashEmbedder(), subjects: DEFAULT_SUBJECTS });
  const at = (dir?: string) => multiplayerMemoryWiring(store, "anna", "local", dir && projectOf(dir));
  const save = (content: string, namespace: Namespace) => store.save({ content, memoryType: "fact", subject: "testing", namespace,
    provenance: { kind: "chat", tool: "memory_save", ref: "s", occurredAt: "2026-12-01T00:00:00Z" }, author: { kind: "user", id: "anna" } });
  await save("The shop tests need port 4000 for the payment stub", at(shop).namespaceFor({ kind: "agent", id: "helper" }));
  await save("Anna wants short payment test reports", at().namespace);
  const seen = (dir: string) => store.search("payment test port reports", at(dir).viewerFor({ kind: "user", id: "anna" }), { k: 10 }).results.map((r) => "content" in r.memory && r.memory.content.split(" ")[0]).sort();
  expect(seen(shop)).toEqual(["Anna", "The"]);
  expect(seen(tree)).toEqual(["Anna", "The"]);
  expect(seen(blog)).toEqual(["Anna"]);
});

test("a project from before watchers existed gets one from the running host, and an older LM can still start it", async () => {
  const home = mkdtempSync(join(tmpdir(), "lm-setup-")), folder = join(home, "agents", workspaceId(join(home, "project")), "factory");
  cpSync(join(import.meta.dir, "fixtures/team-2026-12-19"), folder, { recursive: true, filter: () => true });
  const h = await host(async (agent, _t, call) => { if (agent === "orchestrator") await call("factory_spawn", watcher("disk")); }, { home });
  expect(loadFactory(folder).roles.has("watcher")).toBe(false);
  h.queue().create(owner, { title: "Have the disk watched", text: "Create a watcher.", assignee: "orchestrator", source: "api", deliver: true, request: "disk" });
  await h.tick(1000);
  expect(names(h.roles)).toContain("disk");
  const role = h.roles.forSession(h.roles.sessions.get("disk")!)!;
  expect(role.instructions()).toContain(loadFactory(join(import.meta.dir, "../../../templates/software-factory")).roles.get("watcher")!.instructions);
  h.close();
  // What an older LM reads: the folder alone.
  const older = new FactoryRuntime(loadFactory(folder), join(folder, "../factory.db"));
  expect(older.execution("disk")).toBe("watch");
  older.close();
});

// One effort choice end to end (#727), without a provider: the four
// choices, the legacy rule, what each adapter actually sends (fake binaries
// and fake models only), and the owner's Factory-wide choice.
import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  AgentLoop, CapabilityBroker, EffortUnsupported, FakeProvider, Ledger, WorkspaceManager,
  adoptEffortDefault, effortChoice, nativeEffort, parseEffort, type Attempt, type EffortSettings,
} from "@secondaxis/core";
import { HarnessServer } from "@secondaxis/server";
import { Accounts } from "../src/accounts";
import { Claude, claudeEffortRefusal } from "../src/claude";
import { Codex, codexEffort } from "../src/codex";

const owner = { kind: "user", id: "owner" } as const;

test("four choices, one translation per engine; Ultra Code is ultracode on Claude and ultra on Codex", () => {
  for (const v of ["high", "xhigh", "max", "ultra"]) expect(parseEffort(v)).toEqual({ scope: "shared", value: v });
  expect(nativeEffort({ shared: "xhigh" })).toEqual({ claude: "xhigh", codex: "xhigh" });
  expect(nativeEffort({ shared: "max" })).toEqual({ claude: "max", codex: "max" });
  expect(nativeEffort({ shared: "ultra" })).toEqual({ claude: "ultracode", codex: "ultra" });
  expect(parseEffort("@* xhigh")).toEqual({ target: "*", scope: "shared", value: "xhigh" });
  for (const bad of ["claude ultracode", "claude none", "codex ultra", "ultracode", "low", "@** high", "hyper"]) expect(() => parseEffort(bad)).toThrow();
});

test("legacy rule: exactly one stored choice is the agent's; anything older reads as xhigh and is echoed, never sent", () => {
  expect(effortChoice(undefined)).toEqual({ value: "xhigh", source: "default" });
  expect(effortChoice({}, "max")).toEqual({ value: "max", source: "default" });
  expect(effortChoice({ shared: "ultra" })).toEqual({ value: "ultra", source: "agent" });
  expect(effortChoice({ shared: "low", codex: "none" })).toEqual({ value: "xhigh", source: "legacy", legacy: { shared: "low", codex: "none" } });
  // The four Codex-only xhigh agents from before.
  expect(effortChoice({ codex: "xhigh" })).toEqual({ value: "xhigh", source: "legacy", legacy: { codex: "xhigh" } });
  expect(effortChoice({ shared: "max", claude: "high" })).toMatchObject({ value: "xhigh", source: "legacy" });
});

test("the owner's Factory-wide choice replaces each agent's value and reports what it replaced", () => {
  expect(adoptEffortDefault({}, "xhigh")).toEqual({ settings: { shared: "xhigh" }, changed: true });
  expect(adoptEffortDefault({ codex: "xhigh" }, "xhigh")).toEqual({ settings: { shared: "xhigh" }, changed: true, replaced: { codex: "xhigh" } });
  expect(adoptEffortDefault({ shared: "high" }, "xhigh")).toEqual({ settings: { shared: "xhigh" }, changed: true, replaced: { shared: "high" } });
  expect(adoptEffortDefault({ shared: "xhigh" }, "xhigh")).toEqual({ settings: { shared: "xhigh" }, changed: false });
});

test("Claude refuses a choice the configured model or installed Claude Code cannot run, instead of clamping", () => {
  const current = [2, 1, 321];
  expect(claudeEffortRefusal("xhigh", undefined, null)).toBeUndefined();
  expect(claudeEffortRefusal("max", "claude-opus-5-5", null)).toBeUndefined();
  expect(claudeEffortRefusal("ultracode", "opus", current)).toBeUndefined();
  expect(claudeEffortRefusal("ultracode", undefined, [2, 1, 203])).toBeUndefined();
  expect(claudeEffortRefusal("ultracode", undefined, [2, 1, 202])).toContain("needs Claude Code 2.1.203 or later (installed: 2.1.202)");
  expect(claudeEffortRefusal("ultracode", undefined, null)).toContain("installed: unknown");
  expect(claudeEffortRefusal("xhigh", "claude-opus-4-6", null)).toContain("offers high and max, not xhigh");
  expect(claudeEffortRefusal("ultracode", "claude-sonnet-4-6", current)).toContain("not Ultra Code (xhigh)");
  expect(claudeEffortRefusal("max", "claude-opus-4-6", null)).toBeUndefined();
  expect(claudeEffortRefusal("high", "claude-sonnet-4-5-20250929", null)).toContain("takes no effort level");
  // Internal callers' other levels keep Claude Code's own handling.
  expect(claudeEffortRefusal("low", "claude-opus-4-6", null)).toBeUndefined();
});

test("Codex sends a level only when the selected model advertises it, and never swaps one level for another", () => {
  expect(codexEffort("xhigh", ["low", "medium", "high", "xhigh"], "m")).toEqual({ sent: "xhigh" });
  expect(codexEffort("max", ["low", "medium", "high", "xhigh"], "m")).toEqual({ reason: "unsupported: m offers low, medium, high, xhigh" });
  expect(codexEffort("off", ["none", "low"], "m")).toEqual({ sent: "none" });
  expect(codexEffort("xhigh", undefined, "m")).toEqual({ sent: "xhigh", reason: "not_advertised" });
  expect(codexEffort(undefined, ["low"], "m")).toEqual({});
});

function fakeBin(program: string) {
  const root = mkdtempSync(join(tmpdir(), "loxomi-effort-"));
  const bin = join(root, "cli");
  writeFileSync(bin, "#!" + process.execPath + "\nconst send = (x) => console.log(JSON.stringify(x));\n" + program, { mode: 0o700 });
  return { root, bin, store: new Accounts(root) };
}
function attempt(root: string, provider: "claude" | "codex", effort: string, seen: string[], results: unknown[]): Attempt {
  return {
    account: { name: "demo", provider, tags: [] }, cwd: root, prompt: "go", instructions: "", tools: [],
    signal: AbortSignal.timeout(5000), call: async () => "", text: (t) => seen.push(t), usage() {}, quota() {},
    effort: effort as NonNullable<Attempt["effort"]>,
    effortResult: (requested, sent, reason) => results.push({ requested, sent, ...(reason ? { reason } : {}) }),
  };
}
const codexProgram = (efforts: string) => `
for await (const line of console) {
  const m = JSON.parse(line);
  const reply = (result) => send({ id: m.id, result });
  if (m.method === "initialize") reply({});
  if (m.method === "account/read") reply({ account: { type: "chatgpt" } });
  if (m.method === "account/rateLimits/read") reply({});
  if (m.method === "model/list") reply({ data: [{ model: "gpt-x", isDefault: true, supportedReasoningEfforts: ${efforts} }] });
  if (m.method === "thread/start") reply({ model: "gpt-x", thread: { id: "t" } });
  if (m.method === "turn/start") {
    reply({ turn: { id: "u" } });
    send({ method: "item/completed", params: { threadId: "t", item: { type: "agentMessage", text: "effort=" + ("effort" in m.params ? m.params.effort : "absent") } } });
    send({ method: "turn/completed", params: { threadId: "t", turn: { id: "u", status: "completed" } } });
  }
}`;

test("Codex adapter: xhigh and an advertised ultra reach turn/start; an unadvertised choice is refused before any turn", async () => {
  const levels = (l: string[]) => JSON.stringify(l.map((reasoningEffort) => ({ reasoningEffort })));
  const f = fakeBin(codexProgram(levels(["low", "medium", "high", "xhigh"])));
  const seen: string[] = [], results: unknown[] = [];
  expect((await new Codex(f.store, f.bin).run(attempt(f.root, "codex", "xhigh", seen, results))).outcome).toBe("end");
  await expect(new Codex(f.store, f.bin).run(attempt(f.root, "codex", "ultra", seen, results))).rejects.toBeInstanceOf(EffortUnsupported);
  await expect(new Codex(f.store, f.bin).run(attempt(f.root, "codex", "max", seen, results))).rejects.toThrow(
    "Codex model gpt-x offers low, medium, high, xhigh. Your effort choice is unchanged");
  const u = fakeBin(codexProgram(levels(["high", "xhigh", "max", "ultra"])));
  expect((await new Codex(u.store, u.bin).run(attempt(u.root, "codex", "ultra", seen, results))).outcome).toBe("end");
  // Only the runnable turns started; nothing ran at another level or without one.
  expect(seen).toEqual(["effort=xhigh", "effort=ultra"]);
  expect(results).toEqual([
    { requested: "xhigh", sent: "xhigh" },
    { requested: "ultra", sent: null, reason: "unsupported: gpt-x offers low, medium, high, xhigh" },
    { requested: "max", sent: null, reason: "unsupported: gpt-x offers low, medium, high, xhigh" },
    { requested: "ultra", sent: "ultra" },
  ]);
});

const claudeProgram = (version: string) => `
if (process.argv.includes("--version")) { console.log("${version} (Claude Code)"); process.exit(0); }
const i = process.argv.indexOf("--effort");
for await (const line of console) {
  send({ type: "system", subtype: "init", session_id: "s" });
  send({ type: "result", subtype: "success", session_id: "s", result: "effort=" + (i < 0 ? "absent" : process.argv[i + 1]) });
  break;
}`;

test("Claude adapter passes the exact level, sends ultracode for Ultra Code, and refuses an old Claude Code or a 4.6 model", async () => {
  const f = fakeBin(claudeProgram("2.1.321"));
  f.store.token = async () => "fake-oauth";
  const seen: string[] = [], results: unknown[] = [];
  expect((await new Claude(f.store, f.bin).run(attempt(f.root, "claude", "xhigh", seen, results))).outcome).toBe("end");
  expect((await new Claude(f.store, f.bin).run(attempt(f.root, "claude", "ultracode", seen, results))).outcome).toBe("end");
  expect(seen.join(" ")).toContain("effort=xhigh");
  expect(seen.join(" ")).toContain("effort=ultracode");
  const old = fakeBin(claudeProgram("2.1.150"));
  old.store.token = async () => "fake-oauth";
  await expect(new Claude(old.store, old.bin).run(attempt(old.root, "claude", "ultracode", seen, results))).rejects.toThrow(
    "Ultra Code needs Claude Code 2.1.203 or later (installed: 2.1.150)");
  await expect(new Claude(f.store, f.bin, "claude-opus-4-6").run(attempt(f.root, "claude", "xhigh", seen, results))).rejects.toBeInstanceOf(EffortUnsupported);
  expect(seen.filter((t) => t.startsWith("effort=")).length).toBe(2);
  expect(results).toEqual([
    { requested: "xhigh", sent: "xhigh" },
    { requested: "ultracode", sent: "ultracode" },
    { requested: "ultracode", sent: null, reason: "unsupported: Ultra Code needs Claude Code 2.1.203 or later (installed: 2.1.150)" },
    { requested: "xhigh", sent: null, reason: "unsupported: Claude model claude-opus-4-6 offers high and max, not xhigh" },
  ]);
});

test("/effort @* xhigh: every current agent and new workers run xhigh, replaced values are reported, and a later pick survives restart", async () => {
  const ledger = new Ledger(":memory:");
  let factoryDefault: EffortSettings | undefined;
  const agents = {
    control: async () => new Response(null), webhook: async () => new Response(null), ownerMessage: () => undefined, stop() {},
    effortDefault(next?: EffortSettings | null) {
      if (next !== undefined) factoryDefault = next ?? undefined;
      return factoryDefault;
    },
  };
  const names = new Map<string, string>();
  const models = new Map<string, FakeProvider>();
  const session = (name: string) => {
    const id = ledger.createSession();
    names.set(id, name);
    models.set(name, new FakeProvider(Array.from({ length: 4 }, () => FakeProvider.text("ok"))));
    return id;
  };
  const orchestrator = session("orchestrator");
  const ci = session("ci-agent");
  const review = session("pr-reviewer");
  const docs = session("docs");
  // Earlier state: CI had a #434 Codex-only xhigh override.
  ledger.append(ci, { kind: "ext.effort.preference", author: { kind: "system", id: "effort" },
    payload: { settings: { codex: "xhigh" }, changedBy: owner.id } });
  const makeServer = () => new HarnessServer({
    owner, ledger, broker: new CapabilityBroker(), agents,
    makeLoop(sessionId, l, broker) {
      const name = names.get(sessionId)!;
      return new AgentLoop({
        ledger: l, broker, sessionId, agent: { kind: "agent", id: name }, provider: models.get(name)!, tools: [],
        ...(factoryDefault ? { effortDefault: factoryDefault } : {}),
        factoryAgent: true, // as the host wires a Factory role's session (main.ts)
        workspaces: new WorkspaceManager("none", async () => { throw Error("unexpected attach"); }),
      });
    },
  });
  const server = makeServer();
  for (const id of [orchestrator, ci, review, docs]) server.adopt(id);
  server.effort(orchestrator, owner, "main", "@pr-reviewer high");

  const before = server.effort(orchestrator, owner, "main", "@*");
  expect(before).toContain("Factory default for agents: xhigh");
  expect(before).toContain("@ci-agent · xhigh (older setting, runs as xhigh)");
  expect(before).toContain("@docs · xhigh (default)");
  expect(before).toContain("@pr-reviewer · high");

  // Only the owner, and only from the orchestrator.
  expect(() => server.effort(ci, owner, "main", "@* xhigh")).toThrow();
  expect(() => server.effort(orchestrator, { kind: "user", id: "guest" }, "main", "@* xhigh")).toThrow();
  expect(() => server.effort(orchestrator, owner, "main", "@* low")).toThrow();

  const out = server.effort(orchestrator, owner, "main", "@* xhigh");
  expect(out).toContain("Factory default for agents: xhigh · new workers start with it");
  expect(out).toContain('@ci-agent · xhigh · from the next turn · replaced {"codex":"xhigh"}');
  expect(out).toContain("@docs · xhigh · from the next turn");
  expect(out).toContain('@pr-reviewer · xhigh · from the next turn · replaced {"shared":"high"}');
  expect(factoryDefault).toEqual({ shared: "xhigh" });

  for (const id of [ci, review, docs]) await server.loopFor(id)!.runTurn(owner, "next");
  for (const name of ["ci-agent", "pr-reviewer", "docs"]) {
    expect(models.get(name)!.requests[0]).toMatchObject({ effort: "xhigh" });
    expect(models.get(name)!.requests[0]!.effortOverrides).toBeUndefined();
  }

  // A worker created afterwards starts with the default.
  const fresh = session("new-worker");
  server.adopt(fresh);
  await server.loopFor(fresh)!.runTurn(owner, "first");
  expect(models.get("new-worker")!.requests[0]).toMatchObject({ effort: "xhigh" });

  // A later selection replaces the rollout, and a restart keeps it: the rollout is not replayed.
  server.effort(orchestrator, owner, "main", "@pr-reviewer max");
  const restarted = makeServer();
  restarted.adopt(review);
  expect(restarted.loopFor(review)!.effortSelection).toEqual({ value: "max", source: "agent" });
  await restarted.loopFor(review)!.runTurn(owner, "after restart");
  expect(models.get("pr-reviewer")!.requests[1]).toMatchObject({ effort: "max" });
  expect(server.effort(orchestrator, owner, "main", "@* xhigh")).toContain("@ci-agent · xhigh · unchanged");
  ledger.close();
});

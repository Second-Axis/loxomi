// Task 168: the model picker names real models, and the list comes from the engines themselves.
// Claude Code's initialize reply and Codex's model/list are read by modelCatalog.ts; these tests run the real
// probes against stub CLIs, so a model the code has never seen reaches the picker and the engine's argv.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AutoEngine, CapabilityBroker, Ledger, type Pool } from "@secondaxis/core";
import { HarnessServer } from "@secondaxis/server";
import { Accounts, accountsCommand } from "../src/accounts";
import { Claude } from "../src/claude";
import { autoPlan, selection } from "../src/engines";
import { claudeModels, claudeName, codexModels, discovered, loadCatalog, probeClaude, probeCodex, refreshCatalog, useCatalog } from "../src/modelCatalog";
import { chatModel, claudeModelId, modelChoice, modelChoices, modelRoute, savedChoice, switchable } from "../src/models";

afterEach(() => useCatalog(undefined));

// Claude Code 2.1.357's initialize reply in an empty home (probed 2026-12-22), trimmed to the fields read.
const claude2_1_357 = [
  { value: "default", resolvedModel: "claude-opus-5-6", displayName: "Default (recommended)", description: "Use the default model (currently Opus 5.6) · $4/$20 per Mtok" },
  { value: "opus", resolvedModel: "claude-opus-5-6", displayName: "Opus", description: "Opus 5.6 · For complex work and everyday tasks · $4/$20 per Mtok" },
  { value: "fable", resolvedModel: "claude-fable-5-2", displayName: "Fable", description: "Fable 5.2 · For your toughest challenges · $8/$40 per Mtok" },
  { value: "sonnet", resolvedModel: "claude-sonnet-5-6", displayName: "Sonnet", description: "Sonnet 5.6 · Most efficient for simpler tasks · $2/$10 per Mtok" },
  { value: "haiku", resolvedModel: "claude-haiku-5-5", displayName: "Haiku", description: "Haiku 5.5 · Fastest for quick answers" },
];
// Codex 0.177.3's model/list in an empty CODEX_HOME (probed 2026-12-22): four of its twelve, plus a hidden and a
// superseded one.
const codex0_177_3 = [
  { id: "gpt-6.3-astra", model: "gpt-6.3-astra", displayName: "GPT-6.3-Astra", isDefault: true, hidden: false },
  { id: "gpt-6.2-sol", model: "gpt-6.2-sol", displayName: "GPT-6.2-Sol", isDefault: false, hidden: false },
  { id: "gpt-6.2-astra", model: "gpt-6.2-astra", displayName: "GPT-6.2-Astra", isDefault: false, hidden: false },
  { id: "gpt-6.1-terra", model: "gpt-6.1-terra", displayName: "GPT-6.1 Terra", isDefault: false, hidden: false },
  { id: "internal", model: "internal-preview", displayName: "Hidden", hidden: true },
  // Superseded: Codex names its replacement.
  { id: "gpt-5.5", model: "gpt-5.5", displayName: "GPT-5.5", isDefault: false, hidden: false, upgrade: "gpt-6-sol" },
];

// A stub Claude Code: answers initialize with MODELS, logs every argv, and answers a turn with the --model it got.
function stubClaude(models: unknown[] | "fail") {
  const dir = mkdtempSync(join(tmpdir(), "loxomi-models-test-"));
  const bin = join(dir, "claude"), log = join(dir, "argv.jsonl");
  writeFileSync(bin, `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
const argv = process.argv.slice(2);
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv, home: process.env.HOME, config: process.env.CLAUDE_CONFIG_DIR ?? null }) + "\\n");
${models === "fail" ? "process.exit(1);" : ""}
const send = (x) => console.log(JSON.stringify(x));
for await (const line of console) {
  const m = JSON.parse(line);
  if (m.type === "control_request" && m.request?.subtype === "initialize") {
    send({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response: { models: ${JSON.stringify(models)} } } });
    continue;
  }
  if (m.type === "user") {
    const i = argv.indexOf("--model"), model = i < 0 ? "default" : argv[i + 1];
    send({ type: "system", subtype: "init", session_id: "native", model });
    send({ type: "assistant", message: { model, content: [{ type: "text", text: "ran " + model }] } });
    send({ type: "result", subtype: "success", session_id: "native", result: "ran " + model });
    break;
  }
}
`, { mode: 0o700 });
  const calls = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { argv: string[]; home: string; config: string | null }) : [];
  return { dir, bin, calls };
}
function stubCodex(models: unknown[]) {
  const dir = mkdtempSync(join(tmpdir(), "loxomi-models-test-"));
  const bin = join(dir, "codex");
  writeFileSync(bin, `#!/usr/bin/env bun
const send = (x) => console.log(JSON.stringify(x));
if (process.argv[2] !== "app-server" || !process.env.CODEX_HOME) process.exit(2);
for await (const line of console) {
  const m = JSON.parse(line);
  if (m.method === "initialize") send({ id: m.id, result: {} });
  if (m.method === "model/list") send({ id: m.id, result: { data: ${JSON.stringify(models)} } });
}
`, { mode: 0o700 });
  return { dir, bin };
}

test("names come from the engines' IDs: Claude Opus 5.6, Claude Fable 5.2, GPT-6.3-Astra; aliases count once", () => {
  expect(claudeName("claude-opus-5-6")).toBe("Claude Opus 5.6");
  expect(claudeName("claude-fable-5-2")).toBe("Claude Fable 5.2");
  expect(claudeName("claude-sonnet-5-5-20261101")).toBe("Claude Sonnet 5.5");
  expect(claudeName("claude-3-weird", "Opus 3 · old")).toBe("Claude Opus 3");
  expect(claudeModels(claude2_1_357)).toEqual([
    { provider: "claude", id: "claude-opus-5-6", name: "Claude Opus 5.6", default: true },
    { provider: "claude", id: "claude-fable-5-2", name: "Claude Fable 5.2" },
    { provider: "claude", id: "claude-sonnet-5-6", name: "Claude Sonnet 5.6" },
    { provider: "claude", id: "claude-haiku-5-5", name: "Claude Haiku 5.5" },
  ]);
  // A row with no resolvedModel counts only when its value is already an ID; anything malformed is dropped.
  expect(claudeModels([{ value: "opus" }, { value: "claude-opus-5-5" }, { resolvedModel: "claude-x --flag" }, null]))
    .toEqual([{ provider: "claude", id: "claude-opus-5-5", name: "Claude Opus 5.5" }]);
  expect(codexModels(codex0_177_3).map((m) => [m.id, m.name, m.default ?? false])).toEqual([
    ["gpt-6.3-astra", "GPT-6.3-Astra", true], ["gpt-6.2-sol", "GPT-6.2-Sol", false],
    ["gpt-6.2-astra", "GPT-6.2-Astra", false], ["gpt-6.1-terra", "GPT-6.1 Terra", false],
  ]);
});

test("without an engine list the picker offers the saved choices plus Claude Opus 5.6 and Claude Fable 5.2, all named", () => {
  expect(modelChoices().map((c) => [c.arg, c.name, c.id ?? null])).toEqual([
    ["auto", "Auto", null],
    ["claude-opus-5-6", "Claude Opus 5.6", "claude-opus-5-6"],
    ["claude-fable-5-2", "Claude Fable 5.2", "claude-fable-5-2"],
    ["claude-opus-5-5", "Claude Opus 5.5", "claude-opus-5-5"],
    ["astra-6.3", "GPT-6.3-Astra", "gpt-6.3-astra"],
    ["astra-6.2", "GPT-6.2-Astra", "gpt-6.2-astra"],
    ["sol-6.2", "GPT-6.2-Sol", "gpt-6.2-sol"],
  ]);
  // Every saved value keeps its model.
  expect(["astra-6.3", "astra-6.2", "sol-6.2", "claude-opus-5-5"].map((v) => modelChoice(v).id))
    .toEqual(["gpt-6.3-astra", "gpt-6.2-astra", "gpt-6.2-sol", "claude-opus-5-5"]);
});

test("a model the code has never seen reaches the picker from a stub Claude Code, and selecting it runs that exact ID", async () => {
  const home = mkdtempSync(join(tmpdir(), "loxomi-models-home-"));
  const rows = [...claude2_1_357, { value: "opus-next", resolvedModel: "claude-opus-9-1", displayName: "Opus Next", description: "Opus 9.1 · new" }];
  const cli = stubClaude(rows);
  const codex = stubCodex(codex0_177_3);
  await refreshCatalog(home, { claude: cli.bin, codex: codex.bin });
  // The probe ran with an empty home and config dir: no account, settings or prompt.
  const probe = cli.calls()[0]!;
  expect(probe.argv).toEqual(["-p", "--verbose", "--input-format", "stream-json", "--output-format", "stream-json"]);
  expect(probe.home).toStartWith(tmpdir().replace(/\/$/, ""));
  expect(probe.config).toBe(join(probe.home, ".claude"));
  expect(existsSync(probe.home)).toBeFalse();
  const names = modelChoices().map((c) => c.name);
  expect(names).toEqual(["Auto", "Claude Opus 5.6", "Claude Fable 5.2", "Claude Sonnet 5.6", "Claude Haiku 5.5", "Claude Opus 9.1",
    "Claude Opus 5.5", "GPT-6.3-Astra", "GPT-6.2-Sol", "GPT-6.2-Astra", "GPT-6.1 Terra"]);
  expect(modelChoice("claude-opus-9-1")).toMatchObject({ provider: "claude", id: "claude-opus-9-1", name: "Claude Opus 9.1" });

  // Select it through the host's /model route and run a turn on the real Claude adapter.
  const ledger = new Ledger();
  const store = new Accounts(cli.dir);
  store.token = async () => "dummy-value";
  const pool: Pool = { accounts: async () => [{ provider: "claude", name: "c", tags: [] }], limits: () => undefined, record() {} };
  const owner = { kind: "user", id: "owner" } as const;
  const route = { preferred: "claude" as const };
  const provider = switchable(owner.id, (choice) => new AutoEngine({
    owner: owner.id, pool, cwd: cli.dir, route: modelRoute(route, choice), scope: choice.arg,
    // As native(): a chosen Claude model's ID, else the host's configured one.
    adapters: { claude: new Claude(store, cli.bin, choice.provider === "claude" ? choice.id : "claude-opus-5-5"), codex: { run: async () => ({ outcome: "auth" }) } },
  }), "auto", () => autoPlan(route, { claude: "claude-opus-5-5", codex: undefined }));
  const { AgentLoop, WorkspaceManager } = await import("@secondaxis/core");
  const server = new HarnessServer({
    ledger, owner, broker: new CapabilityBroker(), ownerTurnsOnly: true, port: 0,
    makeLoop: (sessionId, l = ledger, broker = new CapabilityBroker()) => new AgentLoop({
      ledger: l, owner, broker, sessionId, provider, agent: { kind: "agent", id: "orchestrator" }, tools: [],
      workspaces: new WorkspaceManager("none", async () => { throw Error(); }),
    }),
  });
  const { port } = server.start();
  try {
    const id = ledger.createSession();
    server.adopt(id);
    const call = (body?: unknown) => fetch("http://127.0.0.1:" + port + "/session/" + id + "/model?stream=main", {
      method: body ? "POST" : "GET", headers: { authorization: "Bearer " + server.ownerToken, "content-type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }).then((r) => r.json() as Promise<{ choice: string; choices: { value: string; name: string; provider?: string; id?: string }[]; auto: unknown[] }>);
    const before = await call();
    expect(before.choice).toBe("auto");
    expect(before.choices.find((c) => c.value === "claude-opus-9-1")).toEqual({ value: "claude-opus-9-1", name: "Claude Opus 9.1", provider: "claude", id: "claude-opus-9-1" });
    expect(before.auto).toEqual([{ provider: "claude", id: "claude-opus-5-5", name: "Claude Opus 5.5" }, { provider: "codex", id: "gpt-6.3-astra", name: "GPT-6.3-Astra", engineDefault: true }]);
    expect((await call({ choice: "claude-opus-9-1" })).choice).toBe("claude-opus-9-1");
    await server.submit(id, owner, "hello").done;
    const turn = cli.calls().at(-1)!.argv;
    expect(turn[turn.indexOf("--model") + 1]).toBe("claude-opus-9-1");
    expect(ledger.events(id).some((e) => e.kind === "ext.engine.model" && (e.payload as { model?: string }).model === "claude-opus-9-1")).toBeTrue();
    // Claude Opus 5.6, the same way.
    expect((await call({ choice: "claude-opus-5-6" })).choice).toBe("claude-opus-5-6");
    await server.submit(id, owner, "again").done;
    const second = cli.calls().at(-1)!.argv;
    expect(second[second.indexOf("--model") + 1]).toBe("claude-opus-5-6");
    // "opus" is the newest Opus this host knows, and the answer names it.
    expect((await call({ choice: "opus" })).choice).toBe("claude-opus-9-1");
    await server.submit(id, owner, "third").done;
    const third = cli.calls().at(-1)!.argv;
    expect(third[third.indexOf("--model") + 1]).toBe("claude-opus-9-1");
    // The older model runs for whoever chooses it by its full name.
    expect((await call({ choice: "claude-opus-5-5" })).choice).toBe("claude-opus-5-5");
    await server.submit(id, owner, "fourth").done;
    const fourth = cli.calls().at(-1)!.argv;
    expect(fourth[fourth.indexOf("--model") + 1]).toBe("claude-opus-5-5");
  } finally {
    server.stop();
    ledger.close();
  }
});

test("a failed probe falls back to the static list, and a cached list is reused until the binary changes", async () => {
  const home = mkdtempSync(join(tmpdir(), "loxomi-models-home-"));
  const broken = stubClaude("fail");
  await refreshCatalog(home, { claude: broken.bin, codex: join(home, "missing-codex") });
  expect(discovered("claude")).toBeUndefined();
  expect(discovered("codex")).toBeUndefined();
  expect(modelChoices().map((c) => c.name)).toEqual(["Auto", "Claude Opus 5.6", "Claude Fable 5.2", "Claude Opus 5.5", "GPT-6.3-Astra", "GPT-6.2-Astra", "GPT-6.2-Sol"]);

  const cli = stubClaude(claude2_1_357);
  await refreshCatalog(home, { claude: cli.bin });
  expect(cli.calls()).toHaveLength(1);
  expect(JSON.parse(readFileSync(join(home, "model-catalog.json"), "utf8")).claude.models).toHaveLength(4);
  // Another process reads the cache without probing.
  useCatalog(undefined);
  loadCatalog(home);
  expect(discovered("claude")?.map((m) => m.id)).toEqual(["claude-opus-5-6", "claude-fable-5-2", "claude-sonnet-5-6", "claude-haiku-5-5"]);
  await refreshCatalog(home, { claude: cli.bin });
  expect(cli.calls()).toHaveLength(1);
  // An update (a new modification time here) probes again; so does a day-old cache.
  utimesSync(cli.bin, new Date(), new Date(Date.now() + 5000));
  await refreshCatalog(home, { claude: cli.bin });
  expect(cli.calls()).toHaveLength(2);
  await refreshCatalog(home, { claude: cli.bin }, undefined, Date.now() + 25 * 60 * 60 * 1000);
  expect(cli.calls()).toHaveLength(3);
});

test("a saved model the engine no longer lists still runs as its exact ID; new selections must be listed", () => {
  useCatalog({ claude: claudeModels(claude2_1_357) });
  // Claude Code 2.1.357 dropped Opus 5.5 and Sonnet 5.5 from its list.
  expect(modelChoice("claude-opus-5-5")).toMatchObject({ arg: "claude-opus-5-5", id: "claude-opus-5-5", name: "Claude Opus 5.5" });
  expect(() => modelChoice("claude-sonnet-5-5")).toThrow("Unknown model");
  expect(savedChoice("claude-sonnet-5-5")).toMatchObject({ arg: "claude-sonnet-5-5", provider: "claude", id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" });
  expect(() => savedChoice("--model x")).toThrow("Unknown model");
  // Claude Code 2.1.346 listed Opus 5.5 as opus/default and no Opus 5.6; the team template's default still resolves.
  useCatalog({ claude: claudeModels([{ value: "default", resolvedModel: "claude-opus-5-5" }, { value: "fable", resolvedModel: "claude-fable-5-2" }]) });
  expect(modelChoice("claude-opus-5-6")).toMatchObject({ provider: "claude", id: "claude-opus-5-6", name: "Claude Opus 5.6" });
  expect(modelChoices().map((c) => c.name)).toEqual(["Auto", "Claude Opus 5.5", "Claude Fable 5.2", "Claude Opus 5.6",
    "GPT-6.3-Astra", "GPT-6.2-Astra", "GPT-6.2-Sol"]);
  useCatalog({ claude: claudeModels(claude2_1_357) });
  const ledger = new Ledger();
  const built: (string | undefined)[] = [];
  const engine = switchable("owner", (choice) => { built.push(choice.id); return { id: "e", run: async () => { throw new Error("unused"); } }; });
  const id = ledger.createSession();
  ledger.append(id, { kind: "ext.engine.preference", author: { kind: "user", id: "owner" }, payload: { choice: "claude-sonnet-5-5" } });
  expect(engine.sessionModel!(ledger, id)).toBe("claude-sonnet-5-5");
  const options = engine.modelOptions!(ledger, id);
  expect(options.choices.at(-1)).toEqual({ value: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", provider: "claude", id: "claude-sonnet-5-5" });
  ledger.close();
});

test("a name without a version is the newest model of that family this host knows, whatever the order of the list", () => {
  // Nothing listed yet, and a Claude Code from before Opus 5.6: LM still knows Opus 5.6.
  expect([modelChoice("opus").id, savedChoice(" Opus ").id, claudeModelId("opus")]).toEqual(["claude-opus-5-6", "claude-opus-5-6", "claude-opus-5-6"]);
  useCatalog({ claude: claudeModels([{ value: "opus", resolvedModel: "claude-opus-5-5" }]) });
  expect(modelChoice("opus").id).toBe("claude-opus-5-6");
  // Versions count as numbers. A dated snapshot has its model's version.
  useCatalog({ claude: claudeModels(["claude-opus-5-9", "claude-opus-5-10", "claude-opus-4-1-20250805", "claude-sonnet-5-6"].map((resolvedModel) => ({ resolvedModel }))) });
  expect([modelChoice("opus").id, claudeModelId("sonnet")]).toEqual(["claude-opus-5-10", "claude-sonnet-5-6"]);
  // A name with a version and one that this host can't place stay as they are.
  expect(["claude-opus-5-5", "default", "opusplan", "haiku"].map(claudeModelId)).toEqual(["claude-opus-5-5", "default", "opusplan", "haiku"]);
  expect(() => modelChoice("haiku")).toThrow("Unknown model");
});

test("a chat that saved the menu's Claude Opus 5.5 as \"opus\" keeps it, also when the host offers newer ones", async () => {
  useCatalog({ claude: claudeModels(claude2_1_357) });
  const ledger = new Ledger(), built: (string | undefined)[] = [];
  const engine = switchable("owner", (choice) => ({ id: "e", run: async () => { built.push(choice.id); return {} as never; } }));
  const id = ledger.createSession();
  ledger.append(id, { kind: "ext.engine.preference", author: { kind: "user", id: "owner" }, payload: { choice: "opus" } });
  expect(engine.sessionModel!(ledger, id)).toBe("claude-opus-5-5");
  expect(engine.modelOptions!(ledger, id).choices.find((c) => c.value === "claude-opus-5-5")?.name).toBe("Claude Opus 5.5");
  await engine.run({ ledger, sessionId: id, author: { kind: "user", id: "owner" } } as never);
  // Typed now, "opus" is the newest, and what is saved names it. A newer Opus later doesn't change this chat.
  expect(engine.sessionModel!(ledger, id, "opus")).toBe("claude-opus-5-6");
  useCatalog({ claude: claudeModels([...claude2_1_357, { resolvedModel: "claude-opus-9-1" }]) });
  await engine.run({ ledger, sessionId: id, author: { kind: "user", id: "owner" } } as never);
  expect(built).toEqual(["claude-opus-5-5", "claude-opus-5-6"]);
  expect([chatModel("opus"), chatModel("astra-6.3"), chatModel("auto"), chatModel("not a model")]).toEqual(["claude-opus-5-5", "gpt-6.3-astra", "auto", "not a model"]);
  ledger.close();
});

test("the model for Auto: \"opus\" from the command line or lm accounts model reaches Claude Code and the screen as the exact model", async () => {
  const store = new Accounts(mkdtempSync(join(tmpdir(), "loxomi-models-home-")));
  expect(selection([], store).claude).toBeUndefined();
  const lines: string[] = [], log = console.log;
  console.log = (line: string) => { lines.push(line); };
  try { await accountsCommand(["model", "claude", "opus"], store); } finally { console.log = log; }
  expect(lines).toEqual(["claude · claude-opus-5-6"]);
  const auto = selection([], store);
  expect(auto.claude).toBe("claude-opus-5-6");
  expect(autoPlan({ preferred: "claude", only: "claude" }, auto)).toEqual([{ provider: "claude", id: "claude-opus-5-6", name: "Claude Opus 5.6" }]);
  expect(selection(["--claude-model", "opus"], store).claude).toBe("claude-opus-5-6");
  expect(selection(["--claude-model", "claude-opus-5-5"], store).claude).toBe("claude-opus-5-5");
});

test("Auto names what it runs: the routing order, each engine's configured model or its own default", () => {
  useCatalog({ claude: claudeModels(claude2_1_357), codex: codexModels(codex0_177_3) });
  expect(autoPlan({ preferred: "claude" }, { claude: "claude-opus-5-5", codex: "gpt-6.2-astra" })).toEqual([
    { provider: "claude", id: "claude-opus-5-5", name: "Claude Opus 5.5" },
    { provider: "codex", id: "gpt-6.2-astra", name: "GPT-6.2-Astra" },
  ]);
  expect(autoPlan({ preferred: "codex", only: "claude" }, { claude: undefined, codex: undefined })).toEqual([
    { provider: "claude", id: "claude-opus-5-6", name: "Claude Opus 5.6", engineDefault: true },
  ]);
  useCatalog(undefined);
  expect(autoPlan({ preferred: "codex" }, { claude: undefined, codex: undefined })).toEqual([
    { provider: "codex", name: "Codex's default model", engineDefault: true },
    { provider: "claude", name: "Claude Code's default model", engineDefault: true },
  ]);
});

// Opt-in (LOXOMI_REAL_PROBES=1): runs the installed CLIs, which CI doesn't have. On the task 168 host:
// Claude Code 2.1.357 and Codex 0.177.3.
test.if(process.env.LOXOMI_REAL_PROBES === "1")("the real probes read the installed CLIs (no sign-in, no model call)", async () => {
  const claude = join(process.env.HOME ?? "", ".local", "bin", "claude");
  if (existsSync(claude)) {
    const models = await probeClaude(claude);
    expect(models.length).toBeGreaterThan(0);
    expect(models.every((m) => m.id.startsWith("claude-") && m.name.startsWith("Claude "))).toBeTrue();
  }
  const codex = Bun.which("codex");
  if (codex) {
    const models = await probeCodex(codex);
    expect(models.length).toBeGreaterThan(0);
  }
}, 60_000);

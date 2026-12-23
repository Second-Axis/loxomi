// `lm factory upgrade` (#980, narrowed by #1432): its one possible change is the
// root orchestrator's absent permissions.manageEffort → "reports". Every other
// key and agent is left byte-for-byte as the owner has it.
import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { appendFileSync, cpSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadFactory } from "@secondaxis/core";
import { factoryCommand } from "../src/factoryInit";
import { privateDir } from "../src/accounts";
import { lockAgentDirectory, workspaceId } from "../src/agentStore";
const LEAD_TEAM = new URL("../../core/test/fixtures/lead-team", import.meta.url).pathname;

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const skip = async (): Promise<string> => {
  throw new Error("Unexpected question");
};
const json = (path: string) => JSON.parse(readFileSync(path, "utf8"));
const ADD = 'orchestrator · permissions.manageEffort = "reports"';

/** A clean install from the shipped template, then the owner's edits applied by `edit`. */
async function install(edit: (file: (id: string) => string, dest: string) => void = () => {}) {
  const root = mkdtempSync(join(tmpdir(), "factory-upgrade-"));
  dirs.push(root);
  const cwd = join(root, "project");
  const lines: string[] = [];
  const run = (args: string[]) => factoryCommand(args, skip, (t) => lines.push(t), { root, cwd });
  await run(["init", "--defaults", "--template", LEAD_TEAM]);
  const state = join(root, "agents", workspaceId(cwd));
  const dest = join(state, "factory");
  const file = (id: string) => join(dest, "agents", id, "agent.json");
  edit(file, dest);
  loadFactory(dest);
  lines.length = 0;
  return { root, cwd, state, dest, file, lines, run };
}
/** An install made before the grant existed: the template minus the orchestrator's manageEffort. */
const old = (file: (id: string) => string) => {
  const o = json(file("orchestrator"));
  delete o.permissions.manageEffort;
  writeFileSync(file("orchestrator"), JSON.stringify(o, null, 2) + "\n");
};
/** #682 r154: the owner's own customizations on top of an old install. */
const customized = (file: (id: string) => string, dest: string) => {
  old(file);
  const front = json(file("frontend-lead"));
  delete front.permissions.editPrompts; // revoked by deletion: must never come back
  writeFileSync(file("frontend-lead"), JSON.stringify(front, null, 2) + "\n");
  const back = json(file("backend-lead"));
  writeFileSync(file("backend-lead"), JSON.stringify({ ...back, model: "claude-opus-5-5" }, null, 4) + "\n");
  const ci = json(file("ci-management"));
  delete ci.permissions; // an agent with no permissions key
  writeFileSync(file("ci-management"), JSON.stringify(ci, null, 2) + "\n");
  const review = json(file("pr-review"));
  writeFileSync(file("pr-review"), JSON.stringify({ ...review, permissions: {} }, null, 2) + "\n"); // an empty permissions object
  appendFileSync(join(dest, "agents/orchestrator/AGENT.md"), "\n## House rules\n\nOur own text.\n");
};

function snapshot(dest: string) {
  const files: Record<string, string> = {};
  const walk = (dir: string, rel = "") => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path, rel + entry.name + "/");
      else files[rel + entry.name] = readFileSync(path, "utf8");
    }
  };
  walk(dest);
  return files;
}
/** One hash over every path and byte in the instance. */
const treeHash = (dest: string) => {
  const files = snapshot(dest);
  const h = createHash("sha256");
  for (const k of Object.keys(files).sort()) h.update(k + "\0" + files[k] + "\0");
  return h.digest("hex");
};

test("(a) a customized install: the only change is the orchestrator's missing manageEffort; every owner edit stays byte-identical", async () => {
  const f = await install(customized);
  const before = snapshot(f.dest);
  const hash = treeHash(f.dest);
  const orchestrator = json(f.file("orchestrator"));

  await f.run(["upgrade", "--dry-run"]);
  expect(f.lines).toEqual(["Would add " + ADD, "Dry run · nothing written."]);
  expect(treeHash(f.dest)).toBe(hash);

  f.lines.length = 0;
  await f.run(["upgrade"]);
  expect(f.lines).toEqual(["Added " + ADD, "Upgraded " + f.dest + ". It applies at the next lm agents start."]);
  const after = snapshot(f.dest);
  expect(Object.keys(after).sort()).toEqual(Object.keys(before).sort());
  expect(Object.keys(after).filter((k) => after[k] !== before[k])).toEqual(["agents/orchestrator/agent.json"]);
  // The old JSON plus that key, in the file's own format: the only diff is the added line.
  const expected = { ...orchestrator, permissions: { ...orchestrator.permissions, manageEffort: "reports" } };
  expect(json(f.file("orchestrator"))).toEqual(expected);
  expect(after["agents/orchestrator/agent.json"]).toBe(JSON.stringify(expected, null, 2) + "\n");
  // The owner's restrictions and formats are untouched.
  expect(json(f.file("frontend-lead")).permissions).toEqual({});
  expect(json(f.file("ci-management"))).not.toHaveProperty("permissions");
  expect(json(f.file("pr-review")).permissions).toEqual({});
  expect(after["agents/backend-lead/agent.json"]).toContain('\n    "model": "claude-opus-5-5"');
  const loaded = loadFactory(f.dest);
  expect(loaded.agents.get("orchestrator")!.managesEffort).toBe(true);
  expect(loaded.agents.get("frontend-lead")!.editsReports).toBe(false);
  expect([...loaded.agents.values()].filter((a) => a.managesEffort).map((a) => a.id)).toEqual(["orchestrator"]);
});

test("(a) the orchestrator file keeps its own indentation and final newline", async () => {
  for (const [indent, newline] of [[4, true], [0, false], ["\t", true]] as const) {
    const f = await install((file) => {
      const o = json(file("orchestrator"));
      delete o.permissions.manageEffort;
      writeFileSync(file("orchestrator"), JSON.stringify(o, null, indent) + (newline ? "\n" : ""));
    });
    const o = json(f.file("orchestrator"));
    await f.run(["upgrade"]);
    expect(readFileSync(f.file("orchestrator"), "utf8"))
      .toBe(JSON.stringify({ ...o, permissions: { ...o.permissions, manageEffort: "reports" } }, null, indent) + (newline ? "\n" : ""));
  }
});

test("(b) a clean old install gets the same single line; (d) reruns of the dry run and apply are up to date", async () => {
  const f = await install(old);
  const before = snapshot(f.dest);
  await f.run(["upgrade", "--dry-run"]);
  expect(f.lines).toEqual(["Would add " + ADD, "Dry run · nothing written."]);
  expect(snapshot(f.dest)).toEqual(before);
  f.lines.length = 0;
  await f.run(["upgrade"]);
  expect(f.lines).toEqual(["Added " + ADD, "Upgraded " + f.dest + ". It applies at the next lm agents start."]);
  const after = snapshot(f.dest);
  expect(Object.keys(after).filter((k) => after[k] !== before[k])).toEqual(["agents/orchestrator/agent.json"]);
  // A clean old install becomes the shipped template's orchestrator grant.
  expect(json(f.file("orchestrator")).permissions).toEqual({ editPrompts: "direct-reports", manageEffort: "reports" });

  const hash = treeHash(f.dest);
  f.lines.length = 0;
  await f.run(["upgrade", "--dry-run"]);
  await f.run(["upgrade"]);
  expect(f.lines).toEqual(["Up to date · no permission keys to add · " + f.dest, "Up to date · no permission keys to add · " + f.dest]);
  expect(treeHash(f.dest)).toBe(hash);
});

test("(c) a present value is the owner's: \"none\" (or any value) is never replaced; a missing permissions object gains only the key", async () => {
  for (const value of ["none", "reports"]) {
    const f = await install((file) => {
      const o = json(file("orchestrator"));
      writeFileSync(file("orchestrator"), JSON.stringify({ ...o, permissions: { ...o.permissions, manageEffort: value } }, null, 2) + "\n");
    });
    const hash = treeHash(f.dest);
    await f.run(["upgrade", "--dry-run"]);
    await f.run(["upgrade"]);
    expect(f.lines).toEqual(["Up to date · no permission keys to add · " + f.dest, "Up to date · no permission keys to add · " + f.dest]);
    expect(treeHash(f.dest)).toBe(hash);
    expect(loadFactory(f.dest).agents.get("orchestrator")!.managesEffort).toBe(value === "reports");
  }
  // A value the host does not know is refused by the Factory loader before anything is written.
  const bad = await install();
  const o = json(bad.file("orchestrator"));
  writeFileSync(bad.file("orchestrator"), JSON.stringify({ ...o, permissions: { ...o.permissions, manageEffort: "all" } }, null, 2) + "\n");
  const badHash = treeHash(bad.dest);
  await expect(bad.run(["upgrade"])).rejects.toThrow("Unknown effort grant");
  expect(treeHash(bad.dest)).toBe(badHash);
  const f = await install((file) => {
    const o = json(file("orchestrator"));
    delete o.permissions;
    writeFileSync(file("orchestrator"), JSON.stringify(o, null, 2) + "\n");
  });
  await f.run(["upgrade"]);
  expect(json(f.file("orchestrator")).permissions).toEqual({ manageEffort: "reports" });
  expect(loadFactory(f.dest).agents.get("orchestrator")!.editsReports).toBe(false);
});

test("(e) refuses while the agent host holds the workspace lock, by default or naming the live instance, dry run included", async () => {
  const f = await install(customized);
  const hash = treeHash(f.dest);
  const lock = lockAgentDirectory(privateDir(f.state));
  try {
    for (const args of [["upgrade"], ["upgrade", "--dry-run"], ["upgrade", f.dest], ["upgrade", f.dest, "--dry-run"]])
      await expect(f.run(args)).rejects.toThrow("Stop agents first; it applies at the next start.");
  } finally {
    lock.close();
  }
  expect(f.lines).toEqual([]);
  expect(treeHash(f.dest)).toBe(hash);
  await f.run(["upgrade"]);
  expect(loadFactory(f.dest).agents.get("orchestrator")!.managesEffort).toBe(true);
});

test("(f) no orchestrator, or an orchestrator that is not the root coordinator: nothing written, one explicit line", async () => {
  // A renamed coordinator is not guessed at.
  const renamed = await install((file, dest) => {
    old(file);
    renameSync(join(dest, "agents/orchestrator"), join(dest, "agents/boss"));
    for (const id of readdirSync(join(dest, "agents"))) {
      const a = json(file(id));
      writeFileSync(file(id), JSON.stringify({ ...a, ...(id === "boss" ? { id: "boss" } : {}), ...(a.reportsTo === "orchestrator" ? { reportsTo: "boss" } : {}) }, null, 2) + "\n");
    }
  });
  let hash = treeHash(renamed.dest);
  await renamed.run(["upgrade", "--dry-run"]);
  await renamed.run(["upgrade"]);
  expect(renamed.lines).toEqual(Array(2).fill("No change · this Factory has no orchestrator agent, so upgrade adds nothing · " + renamed.dest));
  expect(treeHash(renamed.dest)).toBe(hash);

  // An orchestrator in another role is not the root coordinator.
  const demoted = await install((file) => {
    old(file);
    const o = json(file("orchestrator"));
    writeFileSync(file("orchestrator"), JSON.stringify({ ...o, role: "engineer" }, null, 2) + "\n");
  });
  hash = treeHash(demoted.dest);
  await demoted.run(["upgrade", "--dry-run"]);
  await demoted.run(["upgrade"]);
  expect(demoted.lines).toEqual(Array(2).fill("No change · orchestrator is not the root coordinator (reportsTo null, role coordinator), so upgrade adds nothing · " + demoted.dest));
  expect(treeHash(demoted.dest)).toBe(hash);

  // An orchestrator that reports to another coordinator is not the root either.
  const nested = await install((file, dest) => {
    old(file);
    cpSync(join(dest, "agents/orchestrator"), join(dest, "agents/boss"), { recursive: true });
    const o = json(file("orchestrator"));
    writeFileSync(file("boss"), JSON.stringify({ ...o, id: "boss", name: "Boss", permissions: {} }, null, 2) + "\n");
    writeFileSync(file("orchestrator"), JSON.stringify({ ...o, reportsTo: "boss" }, null, 2) + "\n");
  });
  hash = treeHash(nested.dest);
  await nested.run(["upgrade"]);
  expect(nested.lines).toEqual(["No change · orchestrator is not the root coordinator (reportsTo null, role coordinator), so upgrade adds nothing · " + nested.dest]);
  expect(treeHash(nested.dest)).toBe(hash);
});

test("an explicit directory, links and bad input: --template is gone, links and missing instances are refused", async () => {
  const f = await install(customized);
  const copy = join(f.root, "copy");
  cpSync(f.dest, copy, { recursive: true });
  // Another directory is upgraded on its own; the live instance is untouched.
  await f.run(["upgrade", copy]);
  expect(f.lines).toEqual(["Added " + ADD, "Upgraded " + copy + ". It applies at the next lm agents start."]);
  expect(loadFactory(f.dest).agents.get("orchestrator")!.managesEffort).toBe(false);
  // The scope is fixed in code: a template cannot widen it.
  const template = join(import.meta.dir, "../../core/test/fixtures/lead-team");
  await expect(f.run(["upgrade", "--template", template])).rejects.toThrow("lm factory upgrade [DIR] [--dry-run]");
  await expect(f.run(["upgrade", f.dest, "--template", template, "--dry-run"])).rejects.toThrow();

  const linked = join(f.root, "linked");
  cpSync(f.dest, linked, { recursive: true });
  const outside = join(f.root, "outside.json");
  writeFileSync(outside, readFileSync(join(linked, "agents/orchestrator/agent.json")));
  rmSync(join(linked, "agents/orchestrator/agent.json"));
  symlinkSync(outside, join(linked, "agents/orchestrator/agent.json"));
  await expect(f.run(["upgrade", linked])).rejects.toThrow();
  expect(json(outside).permissions.manageEffort).toBeUndefined();

  await expect(f.run(["upgrade", join(f.root, "missing")])).rejects.toThrow("No factory here");
  await expect(f.run(["upgrade", copy, "--model", "orchestrator=astra-6.3"])).rejects.toThrow();
  await expect(f.run(["init", join(f.root, "fresh"), "--dry-run"])).rejects.toThrow();
});

test("(g) #1482: the effort migration adds no web service grant; an existing grant stays byte-identical", async () => {
  /** The owner's optional pre-allow, written in the file's own indentation. */
  const grant = (file: (id: string) => string, id: string) => {
    const raw = readFileSync(file(id), "utf8");
    const indent = /^\{\n([ \t]+)"/.exec(raw)?.[1] ?? 2;
    const a = JSON.parse(raw);
    writeFileSync(file(id), JSON.stringify({ ...a, permissions: { ...a.permissions, webService: "allow" } }, null, indent) + "\n");
  };
  const mentions = (files: Record<string, string>) => Object.values(files).join("\n").split("webService").length - 1;
  /** A file's lines with JSON separators dropped, so one added key is one added line. */
  const lines = (text: string) => text.split("\n").map((l) => l.replace(/,$/, ""));

  // A fresh install from the template is up to date and never mentions the grant.
  const fresh = await install();
  const freshHash = treeHash(fresh.dest);
  await fresh.run(["upgrade", "--dry-run"]);
  await fresh.run(["upgrade"]);
  expect(fresh.lines).toEqual(Array(2).fill("Up to date · no permission keys to add · " + fresh.dest));
  expect(treeHash(fresh.dest)).toBe(freshHash);
  expect(mentions(snapshot(fresh.dest))).toBe(0);

  const cases: { name: string; edit: (file: (id: string) => string, dest: string) => void; granted: string[] }[] = [
    { name: "template default", edit: old, granted: [] },
    { name: "r154 customized", edit: customized, granted: [] },
    { name: "template default, backend-lead granted", edit: (file) => { old(file); grant(file, "backend-lead"); }, granted: ["backend-lead"] },
    {
      name: "r154 customized, backend-lead and orchestrator granted",
      edit: (file, dest) => { customized(file, dest); grant(file, "backend-lead"); grant(file, "orchestrator"); },
      granted: ["backend-lead", "orchestrator"],
    },
  ];
  for (const c of cases) {
    const f = await install(c.edit);
    const before = snapshot(f.dest);
    expect([c.name, mentions(before)]).toEqual([c.name, c.granted.length]);

    await f.run(["upgrade", "--dry-run"]);
    expect([c.name, f.lines]).toEqual([c.name, ["Would add " + ADD, "Dry run · nothing written."]]);
    expect(snapshot(f.dest)).toEqual(before);
    f.lines.length = 0;
    await f.run(["upgrade"]);
    expect([c.name, f.lines]).toEqual([c.name, ["Added " + ADD, "Upgraded " + f.dest + ". It applies at the next lm agents start."]]);

    const after = snapshot(f.dest);
    expect(Object.keys(after).sort()).toEqual(Object.keys(before).sort());
    expect([c.name, Object.keys(after).filter((k) => after[k] !== before[k])]).toEqual([c.name, ["agents/orchestrator/agent.json"]]);
    // Nothing gains the grant, and every existing grant is kept: granted files other than the orchestrator are byte-identical.
    expect([c.name, mentions(after)]).toEqual([c.name, c.granted.length]);
    for (const id of c.granted.filter((id) => id !== "orchestrator"))
      expect(after["agents/" + id + "/agent.json"]).toBe(before["agents/" + id + "/agent.json"]!);
    // The orchestrator file differs by exactly the manageEffort line; its own grant, if any, is untouched.
    const o = "agents/orchestrator/agent.json";
    const added = lines(after[o]!).filter((l) => !lines(before[o]!).includes(l));
    expect([c.name, added.map((l) => l.trim())]).toEqual([c.name, ['"manageEffort": "reports"']]);
    expect(lines(after[o]!).filter((l) => !l.includes('"manageEffort"'))).toEqual(lines(before[o]!));
    const loaded = loadFactory(f.dest);
    expect([c.name, [...loaded.agents.values()].filter((a) => a.webService).map((a) => a.id).sort()]).toEqual([c.name, [...c.granted].sort()]);
    expect([...loaded.agents.values()].filter((a) => a.managesEffort).map((a) => a.id)).toEqual(["orchestrator"]);

    // Reruns change nothing and still never mention it.
    const hash = treeHash(f.dest);
    f.lines.length = 0;
    await f.run(["upgrade", "--dry-run"]);
    await f.run(["upgrade"]);
    expect(f.lines).toEqual(Array(2).fill("Up to date · no permission keys to add · " + f.dest));
    expect(treeHash(f.dest)).toBe(hash);
  }
});

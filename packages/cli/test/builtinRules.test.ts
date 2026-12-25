import { afterEach, expect, test } from "bun:test";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FactoryRuntime, LM_RULES_WIN, loadFactory, snapshot } from "@secondaxis/core";
import { loadTeam, keepRole, TEMPLATE } from "../src/builtinRules";
import { factoryCommand } from "../src/factoryInit";

// The team LM set up projects with on 2026-12-19, before projects recorded what they were set up from.
const EARLIER = join(import.meta.dir, "fixtures/team-2026-12-19");
const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const temp = () => { const dir = mkdtempSync(join(tmpdir(), "builtin-rules-")); dirs.push(dir); return dir; };
const copy = (from: string) => { const dir = join(temp(), "factory"); cpSync(from, dir, { recursive: true, filter: () => true }); return dir; }; // The filter makes new files, as setup does.
/** A change made in the project an hour after its setup. */
const edit = (folder: string, key: string, change: (text: string) => string) => {
  const file = join(folder, key), later = Date.now() / 1000 + 3600;
  writeFileSync(file, change(readFileSync(file, "utf8")));
  utimesSync(file, later, later);
};
const json = (change: (value: any) => void) => (text: string) => { const value = JSON.parse(text); change(value); return JSON.stringify(value, null, 2) + "\n"; };
const files = (folder: string) => Object.fromEntries((readdirSync(folder, { recursive: true }) as string[]).sort()
  .filter((f) => f !== ".lm-template.json" && statSync(join(folder, f)).isFile()).map((f) => [f, readFileSync(join(folder, f), "utf8")]));
const start = (folder: string, template?: string) => { const log: string[] = []; return { team: loadTeam(folder, (line) => log.push(line), template), log }; };
const init = async (...args: string[]) => {
  const dir = join(temp(), "factory");
  await factoryCommand(["init", dir, "--defaults", ...args], undefined, () => {});
  return dir;
};
const shipped = loadFactory(TEMPLATE);
const instructions = (r: FactoryRuntime, id: string) => r.instructions(id);
const skills = (team: typeof shipped, role: string) => [...team.roles.get(role)!.skills.values()].map((s) => [s.name, s.body]);

test("\"opus\" written by hand in a team's files is the newest Opus for every agent, and the files stay as they are", async () => {
  const folder = await init();
  edit(folder, "factory.json", json((c) => { c.defaultModel = "opus"; }));
  edit(folder, "agents/setup/agent.json", json((c) => { c.model = "opus"; }));
  edit(folder, "agents/orchestrator/agent.json", json((c) => { c.model = "claude-opus-5-5"; }));
  const before = files(folder), { team } = start(folder);
  expect([team.defaultModel, team.agents.get("setup")!.model, team.agents.get("orchestrator")!.model])
    .toEqual(["claude-opus-5-6", "claude-opus-5-6", "claude-opus-5-5"]);
  const r = new FactoryRuntime(team, ":memory:");
  try { expect(r.spawn("orchestrator", "general", "A job", "Read your assigned Queue task.").model).toBe("claude-opus-5-6"); } finally { r.close(); }
  expect(files(folder)).toEqual(before);
});

test("a project from 2026-12-19 that nobody changed follows the installed rules and keeps its folder", () => {
  const folder = copy(EARLIER), before = files(folder);
  const { team, log } = start(folder);
  expect(team.shared).toBe(shipped.shared);
  for (const [name, role] of shipped.roles) {
    expect(team.roles.get(name)).toMatchObject({ instructions: role.instructions, purpose: role.purpose, execution: role.execution });
    expect(team.roles.get(name)!.effort).toBe(role.effort);
    expect(skills(team, name)).toEqual(skills(shipped, name));
  }
  // The project keeps its own agents. No setup agent is added.
  expect([...team.agents.keys()]).toEqual([...loadFactory(EARLIER).agents.keys()]);
  const mine = new FactoryRuntime(team, ":memory:"), theirs = new FactoryRuntime(shipped, ":memory:");
  try {
    expect(instructions(mine, "orchestrator")).toBe(instructions(theirs, "orchestrator"));
    for (const r of [mine, theirs]) {
      r.spawn("orchestrator", "looks-after-disk", "Disk watcher", "Look at the disk.", "watcher");
      r.spawn("orchestrator", "general", "A job", "Read your assigned Queue task.");
    }
    for (const id of ["looks-after-disk", "general"]) expect(instructions(mine, id)).toBe(instructions(theirs, id));
  } finally { mine.close(); theirs.close(); }
  // A role LM no longer ships stays, with the shared skills it had.
  expect([...team.roles.get("reviewer")!.skills.keys()]).toEqual(["manage-worktree", "coordinate-peers", "verify-delivery", "dispatch-work", "review-change"]);
  expect(log).toHaveLength(1);
  for (const name of ["FACTORY.md", "roles/coordinator", "roles/engineer", "roles/watcher", "agents/orchestrator"]) expect(log[0]).toContain(name);
  expect(log[0]).not.toContain("agents/setup");
  expect(log[0]).not.toContain("own text");
  expect(files(folder)).toEqual(before);
  const record = readFileSync(join(folder, ".lm-template.json"), "utf8");
  expect(start(folder).log).toEqual([]);
  expect(readFileSync(join(folder, ".lm-template.json"), "utf8")).toBe(record);
});

test("what a project changed stays, and LM's current rules follow it", () => {
  const folder = copy(EARLIER);
  edit(folder, "roles/engineer/ROLE.md", (t) => t + "\nAlways run the smoke test on port 9.\n");
  edit(folder, "roles/coordinator/ROLE.md", (t) => t + "\nAsk Billing before a price change.\n");
  edit(folder, "skills/dispatch-work/SKILL.md", (t) => t + "\nName the release in every job.\n");
  edit(folder, "agents/backend-lead/AGENT.md", () => "Own the billing service.\n");
  edit(folder, "agents/backend-lead/agent.json", json((a) => { a.name = "Bill"; }));
  edit(folder, "agents/orchestrator/AGENT.md", (t) => t + "\nGreet the owner in French.\n");
  edit(folder, "factory.json", json((c) => { c.roles.engineer.purpose = "Own billing."; c.roles.engineer.skills.push("review-change"); }));
  const { team, log } = start(folder);
  const role = team.roles.get("engineer")!, now = shipped.roles.get("engineer")!;
  expect(team.roles.get("coordinator")!.instructions).toBe(readFileSync(join(folder, "roles/coordinator/ROLE.md"), "utf8").trim() +
    "\n\n" + LM_RULES_WIN + "\n\n" + shipped.roles.get("coordinator")!.instructions);
  // LM's own text here is the one the project changed, so nothing in it is outdated.
  expect(role.instructions).toBe(now.instructions + "\n\nAlways run the smoke test on port 9.");
  expect(role.purpose).toBe("Own billing.");
  for (const name of now.skills.keys()) expect([...role.skills.keys()]).toContain(name);
  const skill = role.skills.get("dispatch-work")!.body;
  expect(skill.indexOf("Name the release in every job.")).toBeLessThan(skill.indexOf(LM_RULES_WIN));
  expect(skill.match(/^name: /gm)).toHaveLength(1);
  expect(team.agents.get("backend-lead")).toMatchObject({ name: "Bill", instructions: "Own the billing service." });
  const r = new FactoryRuntime(team, ":memory:");
  try {
    const all = instructions(r, "orchestrator");
    expect(all.indexOf("Greet the owner in French.")).toBeGreaterThan(0);
    expect(all.slice(all.indexOf("Greet the owner in French."))).toContain(LM_RULES_WIN + "\n\n" + shipped.agents.get("orchestrator")!.instructions);
    // The owner sees and edits only the project's own text.
    expect(r.prompt("orchestrator").instructions).not.toContain(LM_RULES_WIN);
  } finally { r.close(); }
  expect(log).toHaveLength(1);
  expect(log[0]).toContain("own text stays in ");
  for (const key of ["roles/coordinator/ROLE.md", "skills/dispatch-work/SKILL.md", "agents/orchestrator/AGENT.md"]) expect(log[0]!.split("own text")[1]).toContain(key);
});

test("a project's own template stays as it is, also one made from LM's before templates were recorded", async () => {
  const template = copy(TEMPLATE);
  writeFileSync(join(template, "roles/engineer/ROLE.md"), "Our engineers write Rust.\n");
  const recorded = await init("--template", template);
  const earlier = copy(EARLIER);
  writeFileSync(join(earlier, "FACTORY.md"), "Our own way of working.\n");
  const unrecorded = copy(earlier), smaller = copy(EARLIER);
  rmSync(join(smaller, "agents/pr-review"), { recursive: true });
  for (const folder of [recorded, unrecorded, copy(smaller)]) {
    const before = files(folder), { team, log } = start(folder);
    expect(team).toEqual(loadFactory(folder));
    expect(log.length).toBe(folder === recorded ? 0 : 1);
    expect(log.join()).not.toContain("up to date");
    expect(files(folder)).toEqual(before);
    expect(start(folder).log).toEqual([]);
  }
});

test("later versions of LM reach a project, and a change made on the current version stands alone until then", async () => {
  const folder = await init();
  expect(start(folder).log).toEqual([]);
  edit(folder, "roles/watcher/ROLE.md", (t) => t + "\nReport in German.\n");
  expect(start(folder).team.roles.get("watcher")!.instructions).not.toContain(LM_RULES_WIN);
  const next = copy(TEMPLATE);
  edit(next, "roles/watcher/ROLE.md", (t) => t + "\nWatch twice.\n");
  edit(next, "FACTORY.md", (t) => t + "\nBe kind.\n");
  cpSync(join(next, "skills/diagnose-ci"), join(next, "skills/dream"), { recursive: true });
  edit(next, "skills/dream/SKILL.md", (t) => t.replace("name: diagnose-ci", "name: dream"));
  edit(next, "factory.json", json((c) => { c.roles.engineer.skills.push("dream"); }));
  const { team, log } = start(folder, next);
  expect(team.shared).toEndWith("Be kind.");
  expect(team.roles.get("engineer")!.skills.get("dream")!.body).toContain("name: dream");
  const watcher = team.roles.get("watcher")!.instructions;
  expect(watcher.indexOf("Report in German.")).toBeLessThan(watcher.indexOf(LM_RULES_WIN));
  expect(watcher).toEndWith("Watch twice.");
  expect(log).toEqual(["Built-in agent rules · brought up to date: FACTORY.md, roles/watcher, skills/dream, roles/engineer. " +
    "This project's own text stays in roles/watcher/ROLE.md, and LM's current text is added to it."]);
  expect(start(folder, next).log).toEqual([]);
});

test("a template that cannot be used leaves the project on its own copy", async () => {
  const folder = await init(), broken = copy(TEMPLATE);
  writeFileSync(join(broken, "roles/engineer/ROLE.md"), "\n");
  rmSync(join(broken, "skills/dispatch-work"), { recursive: true });
  edit(broken, "factory.json", json((c) => { c.roles.engineer.skills.push("missing"); }));
  const { team, log } = start(folder, broken);
  expect(team).toEqual(loadFactory(folder));
  expect(log).toHaveLength(1);
  expect(log[0]).toContain("not brought up to date");
});

test("saved personal instructions keep working, get LM's newer text and stay readable for an older LM", async () => {
  const folder = await init(), db = join(temp(), "factory.db"), next = copy(TEMPLATE);
  edit(next, "agents/orchestrator/AGENT.md", (t) => t + "\nLM's newer line.\n");
  const open = async <T>(team: typeof shipped, use: (r: FactoryRuntime) => T) => { const r = new FactoryRuntime(team, db); try { return use(r); } finally { r.close(); } };
  // Written by the LM the project was set up with, which knows no built-in version.
  await open(loadFactory(folder), (r) => r.revise(null, "orchestrator", 0, "Mine. Speak French.", "owner"));
  await open(loadTeam(folder, () => {}), (r) => expect(instructions(r, "orchestrator")).not.toContain(LM_RULES_WIN));
  await open(loadTeam(folder, () => {}, next), (r) => {
    const all = instructions(r, "orchestrator");
    expect(all).toContain("Mine. Speak French.\n\n" + LM_RULES_WIN);
    expect(all).toContain("LM's newer line.");
    expect(r.prompt("orchestrator").instructions).toBe("Mine. Speak French.");
    // Back to the original is back to LM's text, which then follows LM again.
    r.revise(null, "orchestrator", 1, r.definition.agents.get("orchestrator")!.instructions, "reset");
    expect(instructions(r, "orchestrator")).not.toContain(LM_RULES_WIN);
    // A change made while seeing the newer text already takes it into account.
    r.revise(null, "orchestrator", 2, "Mine, on the newer text.", "owner");
    expect(instructions(r, "orchestrator")).toContain("Mine, on the newer text.");
    expect(instructions(r, "orchestrator")).not.toContain(LM_RULES_WIN);
  });
  // An older LM compares the source with the file in the folder.
  await open(loadFactory(folder), (r) => expect(instructions(r, "orchestrator")).toContain("Mine, on the newer text."));
});

test("an older LM still starts a project where an agent has a role that LM added later", () => {
  const folder = copy(EARLIER), db = join(temp(), "factory.db");
  const r = new FactoryRuntime(loadTeam(folder, () => {}), db);
  r.beforeSpawn = (role) => keepRole(folder, role);
  r.spawn("orchestrator", "job", "A job", "Do it.");
  expect(loadFactory(folder).roles.has("watcher")).toBe(false);
  r.spawn("orchestrator", "disk", "Disk", "Look at the disk.", "watcher");
  const seen = instructions(r, "disk");
  r.close();
  const older = new FactoryRuntime(loadFactory(folder), db);
  expect(older.execution("disk")).toBe("watch");
  older.close();
  // It counts as LM's, not as the project's own: later versions of the role still arrive.
  const next = copy(TEMPLATE);
  edit(next, "roles/watcher/ROLE.md", (t) => t + "\nWatch twice.\n");
  const again = new FactoryRuntime(loadTeam(folder, () => {}, next), db);
  expect(instructions(again, "disk")).toBe(seen.replace(shipped.roles.get("watcher")!.instructions, shipped.roles.get("watcher")!.instructions + "\n\nWatch twice."));
  again.close();
  expect(existsSync(join(folder, "roles/setup"))).toBe(false);
});

test("the list of earlier versions has the one from 2026-12-19", () => {
  let last: Record<string, string | null> = {};
  const versions = (JSON.parse(readFileSync(join(import.meta.dir, "../src/templateVersions.json"), "utf8")) as (typeof last)[]).map((v) => {
    last = Object.fromEntries(Object.entries({ ...last, ...v }).filter((e) => e[1] !== null));
    return JSON.stringify(Object.entries(last).sort());
  });
  expect(versions).toContain(JSON.stringify(Object.entries(snapshot(EARLIER)).sort()));
});

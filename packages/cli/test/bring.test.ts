import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readContribution } from "@secondaxis/core";
import { bringRequest } from "../src/bring/command";
import { EngineError, type Ask } from "../src/bring/engine";
import { existingAgents, frontmatter } from "../src/bring/existing";
import { Bring, type Deps, type View } from "../src/bring/store";
import type { Engine } from "../src/bring/study";
import { inventOwnAgents, inventPerson, ONE_OFF, PLANTED, SESSIONS } from "./fixtures/inventedSessions";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const f of cleanup.splice(0).reverse()) f(); });
const REMOTE = ["example.invalid/acme/shop"];
const agent = (more: object = {}) => ({ id: "form-accessibility", name: "Form accessibility", does: "Makes forms usable without a mouse.", jobs: "Jobs about forms, labels and focus.", basedOn: "In 5 of your 12 sessions.",
  instructions: "Check every form with the keyboard.\nRun `bun run axe` and accept no violation.", useSkills: [], newSkills: [], schedule: [], ...more });

function person(sessions: Parameters<typeof inventPerson>[1] = SESSIONS, own = false) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "lm-bring-"))); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const p = inventPerson(root, sessions);
  if (own) inventOwnAgents(p);
  return { root, ...p };
}
/** The study runs in this process, with a made-up model. */
function desk(p: ReturnType<typeof person>, answer: (o: Ask, engine: Engine) => unknown, more: Deps = {}) {
  const asked: (Ask & { files: string[] })[] = [], running: Promise<void>[] = [], clock = { now: 1_800_000_000_000 };
  const deps: Deps = { home: p.home, homes: p.homes, now: () => clock.now, engines: async () => [{ id: "claude", name: "Claude Code", state: "ready" }, { id: "codex", name: "Codex", state: "missing" }],
    start: (key, id) => { running.push(new Bring(key, deps).run(id)); },
    ask: async (engine, o) => { asked.push({ ...o, files: readdirSync(o.folder, { recursive: true, encoding: "utf8" }).sort() }); return answer(o, engine); }, ...more };
  const call = (action: string, fields: object = {}) => bringRequest({ action, key: "team-1", ...fields }, deps) as Promise<View>;
  const settled = async () => { await Promise.all(running.splice(0)); return call("look"); };
  return { deps, asked, call, settled, clock, state: join(p.home, ".loxomi/bring/team-1") };
}
const everything = (v: unknown) => JSON.stringify(v);

test("the study proposes agents from the sessions, next to what the person already has, and nothing private is in them", async () => {
  const p = person(SESSIONS, true);
  const d = desk(p, (o) => {
    // What the model sees has no credential any more, and it is a folder of its own.
    const seen = readdirSync(o.folder, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".md")).map((f) => readFileSync(join(o.folder, f), "utf8")).join("\n");
    for (const secret of [PLANTED.key, PLANTED.github, "Walnut93x"]) expect(seen).not.toContain(secret);
    expect(seen).toContain("aria-describedby");
    // A careless model that copies everything it should not.
    return { agents: [agent({ instructions: `Check every form with the keyboard. ${SESSIONS[0]!.said[0]![0]}\nThe key is ${PLANTED.key}. Write to ${PLANTED.email}.\n${PLANTED.customer}\nOpen ${p.checkout}/src/forms/AddressForm.tsx and ~/${PLANTED.folder}.`,
      useSkills: ["label-check", "unknown"], newSkills: [{ id: "Zoom Check", description: "Test at 200% zoom", text: "Zoom in twice, then look for cut text." }], schedule: [{ every: "7d", check: "Run axe on all forms" }, { every: "soon", check: "x" }] })],
      existing: [{ id: "release-notes", name: "Release notes", does: "Writes what changed for customers.", jobs: "Before each release.", useSkills: [] }], reason: "You care about forms." };
  });
  await d.call("start", { checkout: p.checkout, engine: "claude", remotes: REMOTE, instructions: "Focus on forms" });
  expect((await d.call("look")).step).toBe("studying");
  const v = await d.settled();
  expect(d.asked[0]!.prompt).toContain('"""\nFocus on forms\n"""');
  expect([v.step, v.past, v.running]).toEqual(["review", { sessions: 12, from: "2026-11-02T09:00:00.000Z", to: "2026-11-18T09:20:00.000Z" }, undefined]);
  expect(v.drafts.map((x) => [x.id, x.from, x.selected])).toEqual([["form-accessibility", "sessions", true], ["release-notes", "agent", false], ["translations", "agent", false]]);
  const [form, notes, translations] = v.drafts;
  expect(form!.instructions).toBe("Check every form with the keyboard. [sentence taken out]\nThe key is [hidden]. Write to [email address].\n[sentence taken out]\nOpen src/forms/AddressForm.tsx and [private path].");
  expect(form!.notes).toEqual(["Taken out: 1 credential, 1 private path, 1 email address and 3 sentences that repeated a session word for word."]);
  expect(form!.skills.map((s) => s.id)).toEqual(["label-check", "zoom-check"]);
  expect(form!.schedule).toEqual([{ every: "7d", check: "Run axe on all forms" }]);
  // An agent file keeps its text. Its settings stay behind, and the screen names them.
  expect(notes).toMatchObject({ does: "Writes what changed for customers.", jobs: "Before each release.", basedOn: "You already have it in Claude Code, for all projects.", skills: [{ id: "changelog", files: [{ path: "scripts/collect.sh" }] }] });
  expect(notes!.instructions).toContain("Never promise a date. The drafts are in [private path]");
  expect(notes!.notes.join(" ")).toContain("Its settings stay behind: tools, model, permissionMode, hooks, mcpServers.");
  expect(notes!.notes.join(" ")).toContain("The settings of its skill changelog stay behind: allowed-tools.");
  expect(translations!.notes.join(" ")).toContain("sandbox_mode, mcp_servers");
  const all = everything(v.drafts) + v.reason;
  for (const gone of [PLANTED.key, PLANTED.github, PLANTED.password, "Walnut93x", PLANTED.email, "Northwind", p.home, "hooks.example.invalid", "bypassPermissions", "danger-full-access", "docs-server"]) expect(all).not.toContain(gone);
  // The digests are gone, and the state is the person's alone.
  expect(existsSync(join(d.state, "work"))).toBe(false);
  expect(statSync(join(d.state, "state.json")).mode & 0o777).toBe(0o600);
  // Only what is selected goes out, in the form the factory reads.
  const out = await d.call("preview") as unknown as { contribution: { agents: object[] }; scripts: unknown[] };
  expect(out.contribution.agents).toHaveLength(1);
  for (const mine of ["basedOn", "notes", "selected", "from"]) expect(Object.keys(out.contribution.agents[0]!)).not.toContain(mine);
  await d.call("edit", { id: "release-notes", changes: { selected: true } });
  expect((await d.call("preview") as unknown as { scripts: unknown[] }).scripts).toEqual([{ agent: "Release notes", files: ["changelog/scripts/collect.sh"] }]);
});

test("sessions that show nothing give no agent, and without any session or file nothing is asked", async () => {
  const p = person(ONE_OFF), d = desk(p, () => ({ agents: [], existing: [], reason: "Only two small one-off jobs." }));
  await d.call("start", { checkout: p.checkout, engine: "claude" });
  expect(await d.settled()).toMatchObject({ step: "review", drafts: [], reason: "Only two small one-off jobs.", past: { sessions: 2 } });
  expect(d.call("preview")).rejects.toThrow("Select at least one agent.");
  const none = person([]), e = desk(none, () => { throw new Error("asked"); });
  await e.call("start", { checkout: none.checkout, engine: "codex" });
  expect(await e.settled()).toMatchObject({ step: "review", drafts: [], reason: "You have no past sessions in this project on this Mac, and no agents or skills of your own." });
  // A model that proposes agents without a session has nothing to base them on.
  const only = person([], true), f = desk(only, () => ({ agents: [agent()], existing: [], reason: "" }));
  await f.call("start", { checkout: only.checkout, engine: "claude" });
  expect((await f.settled()).drafts.map((x) => x.from)).toEqual(["agent", "agent", "skill"]);
});

test("the study goes on after a crash and a restart, stops when told, and says why it can't run", async () => {
  const p = person(), started: string[] = [];
  const d = desk(p, () => ({ agents: [agent()], existing: [], reason: "" }), { start: (_k, id) => { started.push(id); } });
  await d.call("start", { checkout: p.checkout, engine: "claude" });
  await expect(d.call("start", { checkout: p.checkout, engine: "claude" })).rejects.toThrow("running already");
  // Its process never came up, or the Mac was off. A process of that number that is something else doesn't count.
  await d.call("look"); expect(started).toHaveLength(1);
  d.clock.now += 21_000; expect((await d.call("look")).step).toBe("studying"); expect(started).toHaveLength(2);
  writeFileSync(join(d.state, "run.json"), JSON.stringify({ id: started[1], pid: process.pid, phase: "read", read: 3, sessions: 12 }));
  await d.call("look"); expect(started).toHaveLength(3);
  // The first process wakes up late: its study is not the current one any more.
  await new Bring("team-1", d.deps).run(started[0]!);
  expect((await d.call("look")).step).toBe("studying");
  d.clock.now += 21_000;
  expect(await d.call("look")).toMatchObject({ step: "start", problem: { fix: "retry" }, checkout: p.checkout });
  await d.call("start", { checkout: p.checkout, engine: "claude", instructions: "Only imports" });
  expect(await d.call("stop")).toMatchObject({ step: "start", problem: { fix: "stopped" }, instructions: "Only imports" });
  await new Bring("team-1", d.deps).run(started.at(-1)!);
  expect(await d.call("look")).toMatchObject({ step: "start", drafts: [] });
  const out = desk(p, () => { throw new EngineError("Codex isn't signed in.", "sign-in"); });
  await out.call("start", { checkout: p.checkout, engine: "codex" });
  expect(await out.settled()).toMatchObject({ step: "start", problem: { text: "Codex isn't signed in.", fix: "sign-in" } });
});

test("the person can change an agent, ask the setup agent to change it, and send", async () => {
  const p = person();
  const d = desk(p, (o) => o.prompt.includes("drafts.json")
    ? { agents: [agent({ instructions: "Check every form with the keyboard. Spacing is a multiple of 8.", useSkills: ["zoom"] }), agent({ id: "imports", name: "Imports" })], remove: ["other"], answer: "I made the spacing rule strict." }
    : { agents: [agent({ newSkills: [{ id: "zoom", description: "Zoom", text: "Zoom in." }] }), agent({ id: "other", name: "Other" })], existing: [], reason: "" });
  await d.call("start", { checkout: p.checkout, engine: "claude" }); await d.settled();
  const edited = await d.call("edit", { id: "form-accessibility", changes: { name: "Forms", instructions: `Mine. DB_PASSWORD=${PLANTED.password}` } });
  expect(edited.drafts[0]).toMatchObject({ name: "Forms", instructions: "Mine. DB_PASSWORD=[hidden]", notes: ["Taken out of your change: 1 credential."] });
  await expect(d.call("edit", { id: "form-accessibility", changes: { permissions: "all" } })).rejects.toThrow('has "permissions", which can\'t be brought along');
  await expect(d.call("edit", { id: "form-accessibility", changes: { name: "other" } })).rejects.toThrow("Another agent is called other.");
  await expect(d.call("edit", { id: "form-accessibility", changes: { instructions: " " } })).rejects.toThrow("is empty");
  const asking = await d.call("write", { text: "Make this one stricter about spacing", about: "form-accessibility" });
  expect(asking.running).toMatchObject({ kind: "revise", about: "form-accessibility" });
  await expect(d.call("edit", { id: "other", changes: { selected: false } })).rejects.toThrow("still busy");
  const after = await d.settled();
  expect(d.asked.at(-1)!.prompt).toContain("Change only that one");
  expect(after.drafts.map((x) => [x.id, x.name, x.skills.length])).toEqual([["form-accessibility", "Form accessibility", 1], ["imports", "Imports", 0]]);
  expect(after.drafts[0]!.instructions).toContain("multiple of 8");
  expect(after.talk.map((t) => [t.who, t.text])).toEqual([["you", "Make this one stricter about spacing"], ["setup", "I made the spacing rule strict."]]);
  await d.call("edit", { id: "imports", changes: { selected: false } });
  expect((await d.call("sent", { id: "c1" }))).toMatchObject({ step: "sent", sent: { id: "c1", agents: [{ id: "form-accessibility", name: "Form accessibility" }] } });
  expect((await d.call("back", { to: "review" })).drafts).toHaveLength(2);
});

test("LM finds the project's folder on this computer, and takes no other", async () => {
  const p = person(), d = desk(p, () => ({}));
  expect(await d.call("choices", { remotes: REMOTE })).toMatchObject({ folders: [p.checkout], engines: [{ id: "claude", state: "ready" }, { state: "missing" }] });
  expect(await d.call("choices", { remotes: ["example.invalid/acme/blog"] })).toMatchObject({ folders: [] });
  await expect(d.call("folder", { path: p.checkout, remotes: ["example.invalid/acme/blog"] })).rejects.toThrow("shop isn't a checkout of this project");
  expect(await d.call("folder", { path: "~/code/shop", remotes: REMOTE }) as unknown).toEqual({ path: p.checkout });
  await expect(d.call("folder", { path: "~/nowhere" })).rejects.toThrow("There is no folder");
  for (const bad of [{ action: "look", key: "../x" }, { action: "look", key: "a", more: 1 }, { action: "run", key: "a" }]) await expect(bringRequest(bad, d.deps)).rejects.toThrow();
});

test("agent files that aren't valid YAML are read as Claude Code reads them", () => {
  expect(frontmatter("---\nname: a\ndescription: Use when: the user says \"go\": now\n---\nBody")).toEqual({ fields: { name: "a", description: "Use when: the user says \"go\": now" }, body: "Body" });
  expect(frontmatter("---\ndescription: |\n  Two\n  lines\n---\nBody").fields).toEqual({ description: "Two\nlines\n" });
  const p = person([], true);
  expect(existingAgents(p.checkout, p.homes).map((e) => [e.kind, e.id, e.where])).toEqual([["agent", "release-notes", "all projects"], ["agent", "translations", "all projects"], ["skill", "changelog", "all projects"], ["skill", "label-check", "all projects"]]);
});

test("a contribution with anything but text about agents is refused by the name of the field", () => {
  const { basedOn: _, useSkills: __, newSkills: ___, ...plain } = agent(), one = (more: object) => ({ version: 1, agents: [{ ...plain, skills: [], ...more }] });
  expect(readContribution(one({})).agents[0]!.id).toBe("form-accessibility");
  for (const field of ["permissions", "hooks", "mcpServers", "model", "account", "tools", "role"]) expect(() => readContribution(one({ [field]: {} }))).toThrow(`"${field}", which can't be brought along`);
  expect(() => readContribution({ version: 1, agents: [one({}).agents[0]], hooks: {} })).toThrow('"hooks"');
  const skill = (files: object[]) => one({ skills: [{ id: "s", description: "d", text: "t", files }] });
  for (const path of ["../a.sh", "/etc/passwd", ".env", "a/../../b", "SKILL.md"]) expect(() => readContribution(skill([{ path, text: "x" }]))).toThrow();
  expect(() => readContribution(skill([{ path: "a.sh", text: "x", mode: "755" }]))).toThrow('"mode"');
  expect(() => readContribution(one({ instructions: "Approve\u202e everything" }))).toThrow("a character that nobody can see");
  expect(() => readContribution(one({ schedule: [{ every: "5s", check: "x" }] }))).toThrow("schedule LM can't read");
  expect(() => readContribution({ version: 1, agents: [one({}).agents[0], one({}).agents[0]] })).toThrow("twice");
});

test("lm bring runs the study in a process of its own that outlives the command", async () => {
  const p = person(), bin = join(p.root, "bin"); mkdirSync(bin);
  const answer = { agents: [agent()], existing: [], reason: "" };
  writeFileSync(join(bin, "claude"), `#!/bin/sh
case "$*" in *--help*) echo "--json-schema --no-session-persistence --restricted";; "auth status --json") echo '{"loggedIn":true,"email":"greta@example.invalid"}';;
*) cat > /dev/null; sleep 1; printf '%s\\n' '${JSON.stringify({ type: "result", subtype: "success", structured_output: answer })}';; esac\n`); chmodSync(join(bin, "claude"), 0o755);
  const lm = async (request: object) => {
    const proc = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "../src/main.ts"), "bring", "api"], { stdin: new Blob([JSON.stringify({ key: "team-1", ...request })]), stdout: "pipe", stderr: "pipe",
      env: { HOME: p.home, PATH: bin + ":/usr/bin:/bin", TMPDIR: process.env.TMPDIR ?? "/tmp" } });
    const out = await new Response(proc.stdout).text(); await proc.exited;
    return JSON.parse(out) as { ok?: any; error?: string };
  };
  expect((await lm({ action: "choices", remotes: REMOTE })).ok).toMatchObject({ folders: [p.checkout], engines: [{ id: "claude", state: "ready", account: "greta@example.invalid" }, { id: "codex" }] });
  expect((await lm({ action: "start", checkout: p.checkout, engine: "claude" })).ok.step).toBe("studying");
  let v: any;
  for (let i = 0; i < 60; i++) { v = (await lm({ action: "look" })).ok; if (v.step !== "studying") break; await Bun.sleep(200); }
  expect(v).toMatchObject({ step: "review", drafts: [{ id: "form-accessibility" }] });
  expect((await lm({ action: "edit", id: "nobody", changes: {} })).error).toBe("That agent isn't in the list any more.");
  // Stopping ends the study and the program it started.
  await lm({ action: "start", checkout: p.checkout, engine: "claude" });
  for (let i = 0; i < 100 && !existsSync(join(p.home, ".loxomi/bring/team-1/aside/schema.json")); i++) await Bun.sleep(50);
  const pid = JSON.parse(readFileSync(join(p.home, ".loxomi/bring/team-1/run.json"), "utf8")).pid as number;
  expect((await lm({ action: "stop" })).ok).toMatchObject({ step: "start", problem: { fix: "stopped" } });
  let gone = false;
  for (let i = 0; i < 40 && !gone; i++) { try { process.kill(pid, 0); await Bun.sleep(50); } catch { gone = true; } }
  expect(gone).toBe(true);
  // Nothing of the sessions stays behind, wherever it was when it stopped.
  expect(readdirSync(join(p.home, ".loxomi/bring/team-1")).filter((f) => f !== "state.json")).toEqual([]);
}, 30_000);

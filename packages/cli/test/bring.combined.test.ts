// "Bring your agents" from a teammate's computer to the team and back (task 981), through every real part: the page's local
// server, `lm bring` and its study there, the relay, the connector and the owner's host. See fixtures/bringStack.ts.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Joined, JoinStep } from "../../../apps/factory-ui/lib/team/types";
import type { Contribution, Preview, Study } from "../../../apps/factory-ui/lib/bring";
import { GRETA, NOAH, ownerSide, teammateSide } from "./fixtures/bringStack";
import { PLANTED } from "./fixtures/inventedSessions";

// The page's server is checked by its own compiler settings, so it is loaded by its path here.
const UI = "../../../apps/factory-ui/";
const { bridge: local } = await import(UI + "tests/as-owner") as { bridge: (req: Request, connect: never, lookup: unknown, list: never) => Promise<Response> };
const { useKeys } = await import(UI + "lib/team/relay") as { useKeys: (keys: unknown) => void };

let owner: Awaited<ReturnType<typeof ownerSide>>, greta: ReturnType<typeof teammateSide>, joined: Joined;
const kept = new Map<string, string>(), before = { ...process.env };
beforeAll(async () => {
  owner = await ownerSide();
  greta = teammateSide();
  Object.assign(process.env, { LM_TEAMS_DIR: greta.teams, LM_TEAMS_GOOGLE: owner.google.endpoints, LM_COMMAND_FILE: greta.commandFile, HOME: greta.home });
  useKeys({ get: async (t: string) => kept.get(t), set: async (t: string, v: string) => { kept.set(t, v); return true; }, delete: async (t: string) => { kept.delete(t); } });
}, 30_000);
afterAll(() => { process.env = before; useKeys(undefined); owner.stop(); greta.clean(); });

/** One request of the page in the teammate's LM.app. */
const rpc = async (body: Record<string, unknown>, headers: Record<string, string> = {}) => local(new Request("http://127.0.0.1:3410/api/factory", { method: "POST",
  headers: { host: "127.0.0.1:3410", origin: "http://127.0.0.1:3410", "x-factory": "1", "content-type": "application/json", ...headers }, body: JSON.stringify(body) }),
  (() => { throw new Error("no local host here"); }) as never, async () => { throw new Error("no local host here"); }, (() => []) as never);
const ok = async <T>(body: Record<string, unknown>) => { const r = await rpc(body), v = await r.json(); if (r.status !== 200 && r.status !== 202) throw new Error(r.status + " " + JSON.stringify(v)); return v as T; };
const mine = <T = Study>(op: string, fields: object = {}) => ok<T>({ op: "study-" + op, project: joined.project.id, ...fields });
const team = <T>(action: string, fields: object = {}) => ok<T>({ op: "bring-agents", project: joined.project.id, factory: joined.factory.id, action, ...fields });
const states = async () => (await team<{ contributions: Contribution[] }>("state")).contributions;
const until = async <T>(what: string, look: () => Promise<T | false | undefined>) => {
  for (let i = 0; i < 400; i++) { const v = await look(); if (v) return v; await Bun.sleep(50); }
  throw new Error("Waited too long for " + what);
};
const reviewed = () => until("the study", async () => { const s = await mine("look"); if (s.problem) throw new Error(s.problem.text); return s.step === "review" && !s.running && s; });

test("a teammate joins with the owner's code, and LM knows the project's folder on their computer", async () => {
  const step = await ok<JoinStep>({ op: "join-start", code: await owner.invite(GRETA) });
  owner.google.state.who = GRETA;
  await fetch(step.url!);
  const done = await until("the join", async () => { const s = await ok<JoinStep>({ op: "join-step", id: step.id }); return s.state !== "waiting" && s.state !== "joining" && s; });
  expect(done.state).toBe("joined");
  joined = done.joined!;
  expect([joined.owner.name, joined.project.remotes]).toEqual(["Olivia", ["example.invalid/acme/shop"]]);
  expect(await mine("choices")).toMatchObject({ folders: [greta.checkout], engines: [{ id: "claude", state: "ready", account: "greta@example.invalid" }, { id: "codex" }] });
}, 30_000);

test("the study runs here on their own account, and only what they selected and saw is sent", async () => {
  expect(await mine("start", { checkout: greta.checkout, engine: "claude", instructions: "My imports and forms" })).toMatchObject({ step: "studying" });
  const s = await reviewed();
  expect(s.drafts.map((d) => [d.id, d.from, d.selected])).toEqual([["form-accessibility", "sessions", true], ["price-import", "sessions", true], ["release-notes", "agent", false], ["translations", "agent", false], ["label-check", "skill", false]]);
  await mine("edit", { id: "release-notes", changes: { selected: true } });
  await mine("edit", { id: "label-check", changes: { selected: true } });
  // Nothing has reached the team by now.
  expect(owner.arrived.join("\n")).not.toContain("price-import");
  const p = await mine<Preview>("preview");
  expect([p.contribution.agents.map((a) => a.id), p.scripts]).toEqual([["form-accessibility", "price-import", "release-notes", "label-check"], [{ agent: "Release notes", files: ["changelog/scripts/collect.sh"] }]]);

  owner.offline();
  const away = await rpc({ op: "bring-agents", project: joined.project.id, factory: joined.factory.id, action: "send", contribution: p.contribution });
  expect([away.status, (await away.json()).code]).toEqual([503, "owner_offline"]);
  expect((await mine("look")).step).toBe("review");
  await owner.online();

  const { contribution } = await team<{ contribution: Contribution }>("send", { contribution: p.contribution });
  expect(await mine("sent", { id: String(contribution.id) })).toMatchObject({ step: "sent", sent: { id: "1" } });
  const arrived = owner.arrived.find((b) => b.includes("price-import"))!;
  expect(JSON.parse(arrived)).toEqual({ contribution: p.contribution });
  // No session, digest, credential, address, customer or path of theirs in anything that arrived or that the owner's Mac keeps.
  const all = owner.arrived.join("\n") + readdirSync(owner.host.home, { recursive: true, encoding: "utf8" }).map((f) => join(owner.host.home, f)).filter((f) => statSync(f).isFile()).map((f) => readFileSync(f, "latin1")).join("\n");
  for (const secret of [PLANTED.key, PLANTED.github, PLANTED.password, "Walnut93x", PLANTED.email, PLANTED.customer.slice(0, 40), "contract-2026", greta.home, "Go through src/forms", "bypassPermissions", "hooks.example.invalid", "danger-full-access"])
    expect([secret, all.includes(secret)]).toEqual([secret, false]);
  expect(existsSync(join(greta.home, ".loxomi/bring", joined.project.id, "work"))).toBe(false);
}, 60_000);

test("one card asks the owner, and after the yes the agents are in the team without a restart, also the agent file and the skill", async () => {
  await owner.host.idle();
  const card = owner.host.card()!;
  expect(owner.host.queue.openAsks()).toHaveLength(1);
  expect(card.action).toBe("Take what Greta brings into the team: 2 new agents and 1 change to agents you have.");
  expect((await states())[0]!.agents.map((a) => [a.id, a.state])).toEqual([["form-accessibility", "waiting"], ["price-import", "waiting"], ["release-notes", "left_out"], ["label-check", "waiting"]]);
  const ids = () => owner.host.factory.directory().map((a) => a.id);
  expect(ids()).not.toContain("price-import");
  expect((await owner.host.answer("Approve")).status).toBe(200);
  expect(ids()).toEqual(expect.arrayContaining(["price-import", "label-check", "checkout-helper"]));
  const now = (await states())[0]!;
  expect(now.agents.map((a) => [a.id, a.state, a.agent?.name])).toEqual([["form-accessibility", "merged", "Checkout helper"], ["price-import", "in_team", "Price import"],
    ["release-notes", "left_out", "Release writer"], ["label-check", "in_team", expect.any(String)]]);
  expect(owner.host.factory.prompt("checkout-helper").instructions).toContain("Each field has a visible label");
  // Another person has both in their team right away.
  const noah = await owner.host.join(NOAH), seen = (await owner.host.http(noah, "GET", owner.host.base + "/tasks")).json;
  expect(seen.workers.map((w: { id: string }) => w.id)).toEqual(expect.arrayContaining(["price-import", "label-check"]));
}, 30_000);

test("no second factory on the teammate's computer, and the study's requests stay on it", async () => {
  // A factory is a folder of its own in ~/.loxomi with a host's registration. The study leaves only its own folder there.
  expect(readdirSync(join(greta.home, ".loxomi"))).toEqual(["bring"]);
  const refused = await rpc({ op: "study-look", project: joined.project.id }, { "x-loxomi-remote": "1" });
  expect([refused.status, (await refused.json()).error]).toEqual([404, "Unknown project."]);
  for (const [body, status] of [[{ op: "study-look", project: joined.project.id, more: 1 }, 400], [{ op: "study-run", project: joined.project.id }, 400], [{ op: "study-look", project: "0".repeat(64) }, 404]] as const)
    expect((await rpc(body)).status).toBeGreaterThanOrEqual(status);
  expect(owner.arrived.some((b) => b.includes("study-"))).toBe(false);
});

test("signed out in Terminal: they sign in here, the login stays on their own computer, and the study runs on it", async () => {
  const other = teammateSide({ signedOut: true }), start = (fields: object) => mine("start", { checkout: other.checkout, engine: "claude", ...fields });
  Object.assign(process.env, { LM_COMMAND_FILE: other.commandFile, HOME: other.home });
  type Signin = { id: string; label: string; state: string; url?: string; localUrl?: string; account?: string; error?: string };
  const signin = (what: string, fields: object) => mine<Signin>("signin-" + what, fields), refused = async (what: string, fields: object) => { const r = await rpc({ op: "study-signin-" + what, project: joined.project.id, ...fields }); return [r.status, (await r.json()).code]; };
  const engines = async () => (await mine<{ engines: { id: string; state: string; account?: string; signin?: string }[] }>("choices")).engines.filter((e) => e.id === "claude");
  try {
    expect(await engines()).toEqual([{ id: "claude", name: "Claude Code", state: "signed-out" }] as never);
    const sent = owner.arrived.length;

    // The browser on this computer comes back by itself.
    const max = await signin("start", { label: "Greta Max" });
    expect([max.state, new URL(max.url!).host, new URL(new URL(max.localUrl!).searchParams.get("redirect_uri")!).hostname]).toEqual(["waiting", "claude.com", "localhost"]);
    expect(await (await fetch(other.atClaude(max.localUrl!, "greta@home.example").back)).text()).toContain("Signed in to Claude");
    const { account, state } = await signin("status", { id: max.id });
    expect(state).toBe("signed_in");
    expect(await engines()).toEqual([{ id: "claude", name: "Claude Code", state: "ready", account: "Greta Max", signin: account }] as never);
    // Or with the code from Claude's page. A name is taken once, a sign-in that was given up leaves nothing, and only one waits.
    expect(await refused("start", { label: "greta max" })).toEqual([409, "conflict"]);
    const given = await signin("start", { label: "Given up" }), next = await signin("start", { label: "Greta Pro" });
    expect(await refused("status", { id: given.id })).toEqual([404, "not_found"]);
    expect((await signin("code", { id: next.id, code: other.atClaude(next.url!, "greta@work.example").pasted })).state).toBe("signed_in");
    expect((await signin("cancel", { id: (await signin("start", { label: "Third" })).id })).state).toBe("cancelled");
    expect((await engines()).map((e) => e.account)).toEqual(["Greta Max", "Greta Pro"]);

    // The study runs on the one they chose. The program gets the login, and nobody could read it on the way.
    await expect(start({ signin: "signin-0000000000000000" })).rejects.toThrow("isn't on this Mac any more");
    expect(await start({ signin: account })).toMatchObject({ step: "studying", signin: account });
    expect((await reviewed()).drafts[0]!.id).toBe("form-accessibility");
    expect(other.logins()).toEqual([{ email: "greta@home.example", own: false, seen: false, settings: expect.stringContaining("/bring/") }]);
    const files = readdirSync(other.home, { recursive: true, encoding: "utf8" }).map((f) => join(other.home, f)).filter((f) => statSync(f).isFile()).map((f) => readFileSync(f, "latin1")).join("\n");
    for (const token of [...other.claude.accessTokens(), ...other.claude.refreshTokens()]) expect([files.includes(token), owner.arrived.join("\n").includes(token)]).toEqual([false, false]);
    expect(owner.arrived.slice(sent).join("\n")).not.toMatch(/signin-|Greta Max|home\.example/);

    // Ended at Claude: the screen names the account, and signing in again keeps it.
    other.claude.revoke(other.claude.familyOf("greta@home.example")!.id);
    await start({ signin: account });
    const failed = await until("the study to say why", async () => { const v = await mine("look"); return v.problem && v; });
    expect([failed.step, failed.problem]).toEqual(["start", { text: "Your Claude sign-in “Greta Max” has run out or was ended. Sign in again, then start here.", fix: "sign-in" }]);
    const again = await signin("start", { label: "Greta Max", replace: account });
    await fetch(other.atClaude(again.localUrl!, "greta@home.example").back);
    expect((await signin("status", { id: again.id })).account).toBe(account);
    await start({ signin: account });
    expect((await reviewed()).step).toBe("review");
    expect(readdirSync(join(other.home, ".loxomi")).sort()).toEqual(["bring", "claude-signins"]);
  } finally { Object.assign(process.env, { LM_COMMAND_FILE: greta.commandFile, HOME: greta.home }); other.clean(); }
}, 60_000);

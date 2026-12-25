// Joining a team's project and working in it through LM.app's server (task 993). Real: this app's bridge, the relay and the
// connector. Fakes on this Mac: Google (packages/remote/test/fakeGoogle.ts), the host behind the connector and the Keychain.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { relayConfig } from "../../../packages/remote/src/config";
import { Connector, TEAM_APP } from "../../../packages/remote/src/connector";
import { MemoryEnrollments } from "../../../packages/remote/src/enrollment";
import { googleVerifier } from "../../../packages/remote/src/google";
import { makeLog } from "../../../packages/remote/src/redact";
import { Relay } from "../../../packages/remote/src/relay";
import { fakeGoogle } from "../../../packages/remote/test/fakeGoogle";
import { CLIENT_ID, DOMAIN, fakeHost } from "../../../packages/remote/test/fixtures";
import { bridge } from "./as-owner";
import { encodeInvite } from "../lib/team/invite";
import type { TeamKeys } from "../lib/team/keys";
import { dropLive, useKeys } from "../lib/team/relay";
import { joined, setFolder } from "../lib/team/store";
import { TEAM_PROTOCOL, type JoinStep, type TeamNow } from "../lib/team/types";

const dir = mkdtempSync(join(tmpdir(), "lm-team-")), teams = join(dir, "teams");
process.env.LM_TEAMS_DIR = teams;
const WS = createHash("sha256").update("atlas").digest("hex"), KABIR = "kabir@" + DOMAIN, RIYA = "riya@" + DOMAIN, SECRET = "s".repeat(40);
const google = await fakeGoogle({ clientId: CLIENT_ID, secret: "GOCSPX-stand-in" });
process.env.LM_TEAMS_GOOGLE = google.endpoints;
const kept = new Map<string, string>();
const keys: TeamKeys = { get: async t => kept.get(t), set: async (t, v) => { kept.set(t, v); return true; }, delete: async t => { kept.delete(t); } };
useKeys(keys);

// ---- the owner's Mac and the relay. The page and the relay are two addresses, as in production.
const host = fakeHost({ atlas: { ["user:" + KABIR]: "user", ["user:" + RIYA]: "user" } }, { revokeOnRemove: true });
const verify = googleVerifier({ clientId: CLIENT_ID, domain: DOMAIN, fetchJwks: google.iss.jwks as never });
let config: Record<string, unknown> = {};
const page = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: req => new URL(req.url).pathname === "/config.js"
  ? new Response("window.LOXOMI_REMOTE = Object.freeze(" + JSON.stringify(config) + ");\n") : new Response("", { status: 404 }) });
const PAGE = "http://127.0.0.1:" + page.port;
const relay = new Relay({ config: relayConfig({ REMOTE_WORKSPACE_DOMAIN: DOMAIN, REMOTE_GOOGLE_CLIENT_ID: CLIENT_ID, REMOTE_ALLOWED_ORIGIN: PAGE, PORT: "0",
  REMOTE_CONNECTORS: JSON.stringify([{ id: "home", secretSha256: createHash("sha256").update(SECRET).digest("hex"), workspaces: [{ id: WS, name: "Atlas" }] }]) },
  { allowInsecureOrigin: true }), verify, log: makeLog(() => [], () => {}), headTimeoutMs: 3000 }).start();
config = { relayUrl: relay.url, clientId: CLIENT_ID, domain: DOMAIN, nativeClientId: CLIENT_ID, nativeClientSecret: "GOCSPX-stand-in" };
const asked: Record<string, unknown>[] = [];
let cut = false; // the owner's Mac answers half a sentence, as when a connection breaks
const connect = async () => {
  const c = new Connector({ relayUrl: relay.url.replace("http", "ws") + "/v1/connect", connectorId: "home", secret: SECRET, workspaces: [WS], verify, allowInsecureRelay: true,
    credentials, baseFor: async () => host.base, ownerDir: dir, ownerRecheckMs: 50, log: makeLog(() => [], () => {}), retryMs: 20,
    owner: async () => Response.json({}),
    member: async body => {
      asked.push(body);
      if (cut) return new Response('{"sessions":[', { headers: { "content-type": "application/json" } });
      if (body.op !== "events") return Response.json({ sessions: [], workers: [{ name: "orchestrator-kabir", you: true }] });
      return new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode('{"type":"live"}\n')); } }), { headers: { "content-type": "application/x-ndjson" } });
    } });
  await c.start();
  return c;
};
const credentials = new MemoryEnrollments(fetch, { perMember: 100, perWorkspace: 100, windowMs: 1000 });
let connector = await connect();

// ---- the teammate's Mac: LM.app's page and server
const LOCAL = join(dir, "notes");
mkdirSync(LOCAL);
const localId = createHash("sha256").update(LOCAL).digest("hex");
const list = () => [{ id: localId, name: "notes" }];
const rpc = async (body: Record<string, unknown>, headers: Record<string, string> = {}) => bridge(new Request("http://127.0.0.1:3410/api/factory", { method: "POST",
  headers: { host: "127.0.0.1:3410", origin: "http://127.0.0.1:3410", "x-factory": "1", "content-type": "application/json", ...headers }, body: JSON.stringify(body) }),
  (() => { throw new Error("no local host here"); }) as never, async () => { throw new Error("no local host here"); }, list as never);
const ok = async <T = Record<string, unknown>>(body: Record<string, unknown>) => { const r = await rpc(body), v = await r.json(); assert.equal(r.status, 200, JSON.stringify(v)); return v as T; };
const no = async (body: Record<string, unknown>, status: number, code: string) => {
  const r = await rpc(body), v = await r.json() as { error: string; code?: string };
  assert.deepEqual([r.status, v.code], [status, code], JSON.stringify(v));
  return v.error;
};
const until = async <T>(what: string, check: () => Promise<T | false | undefined> | T | false | undefined, ms = 5000) => {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(5)) { const v = await check(); if (v) return v; }
  throw new Error("timed out: " + what);
};
const over = (id: string) => until("the step to end", async () => { const s = await ok<JoinStep>({ op: "join-step", id }); return s.state !== "waiting" && s.state !== "joining" && s; });
/** The person opens Google's page in their browser and signs in as `who`. */
async function signIn(step: JoinStep, who: string | undefined) {
  google.state.who = who;
  const back = await (await fetch(step.url!)).text();
  assert.match(back, /Go back to LM/);
  return over(step.id);
}
const codeFor = (email: string, code = host.codeOf("user:" + email)) => encodeInvite({ page: PAGE, workspace: WS, code, email })!;
const failed = (s: JoinStep, code: string, words: RegExp) => { assert.equal(s.state, "failed", JSON.stringify(s)); assert.equal(s.error!.code, code); assert.match(s.error!.message, words); };
let passes = 0;
async function test(name: string, check: () => Promise<void> | void) { await check(); passes++; console.log("PASS", name); }

try {
  await test("text that is no code is refused before anything is opened", async () => {
    assert.match(await no({ op: "join-start", code: "hello" }, 400, "bad_code"), /isn't a whole code/);
    // The code that LM gives while something is missing on the owner's side (task 1572). It is whole, and updating LM alone gives the same kind again.
    const bare = host.codeOf("user:" + KABIR);
    for (const code of [bare, "sau_-vVmGNKpDoclotibTGdGQu0pSCs_CZQR", "  " + bare + "\n", "Hi Kabir, here is your code: " + bare + "\nSee you, Sam"]) {
      const says = await no({ op: "join-start", code }, 400, "bad_code");
      assert.match(says, /doesn't work in LM on your Mac.*turn on Remote access.*New sign-in code.*update/s, "what the owner has to do, in this order");
      assert.doesNotMatch(says, /part of the code|whole/);
    }
    assert.match(await no({ op: "join-start", code: codeFor(KABIR).slice(0, 60) }, 400, "bad_code"), /isn't a whole code/, "one that is cut off");
    assert.equal(google.state.asked.length, 0);
  });

  await test("another Google account is refused, and the code still works afterwards", async () => {
    const step = await ok<JoinStep>({ op: "join-start", code: codeFor(KABIR) });
    assert.deepEqual([step.state, step.email, step.address], ["waiting", KABIR, new URL(PAGE).host]);
    failed(await signIn(step, RIYA), "wrong_account", new RegExp("signed in as " + RIYA + ".*code is for " + KABIR + ".*still works"));
    const g = google.state.asked.at(-1)!;
    assert.deepEqual([g.scope, g.login_hint, g.access_type, g.code_challenge_method], ["openid email", KABIR, "offline", "S256"]);
    assert.ok(!JSON.stringify(await ok({ op: "projects" })).includes("Atlas"));
    // The person cancels at Google the next time.
    const again = await ok<JoinStep>({ op: "join-retry", id: step.id });
    google.state.who = undefined;
    assert.match(await (await fetch(again.url!)).text(), /You aren't signed in/);
    failed(await over(step.id), "cancelled", /cancelled/);
  });

  let id = "";
  await test("the owner's Mac is off: said so, then the same sign-in goes on when it is back", async () => {
    connector.stop();
    const step = await ok<JoinStep>({ op: "join-start", code: codeFor(KABIR) });
    const s = await signIn(step, KABIR);
    failed(s, "owner_offline", /owner's Mac is off or not connected/);
    assert.equal(s.error!.retry, true);
    connector = await connect();
    const before = google.state.asked.length;
    await ok({ op: "join-retry", id: step.id });
    const done = await over(step.id);
    assert.equal(done.state, "joined", JSON.stringify(done));
    assert.equal(google.state.asked.length, before);
    assert.deepEqual(done.joined, { project: { id: done.joined!.project.id, name: "Atlas", remotes: ["github.com/acme/atlas"] }, factory: { id: "atlas", name: "Atlas" },
      owner: { name: "Olivia" }, me: { id: "user:" + KABIR, name: "Kabir" } });
    id = done.joined!.project.id;
  });

  await test("the project is in the list beside the person's own, and no token is on the disk or in an answer", async () => {
    const rows = await ok<{ id: string; name: string; team?: unknown }[]>({ op: "projects" });
    assert.deepEqual(rows.map(r => [r.id, r.name, !!r.team]), [[localId, "notes", false], [id, "Atlas", true]]);
    assert.deepEqual(rows[1]!.team, joined(id));
    const file = join(teams, id + ".json"), text = readFileSync(file, "utf8");
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(statSync(teams).mode & 0o777, 0o700);
    for (const secret of [kept.get(id)!, "eyJ", host.codeOf("user:" + KABIR)]) assert.ok(!text.includes(secret) && !JSON.stringify(rows).includes(secret));
    assert.ok(existsSync(join(teams, "returned")), "LM.app learns that the person is back from Google");
  });

  await test("chats, Settings and the Queue answer in the page's shapes, as the teammate", async () => {
    assert.deepEqual(await ok({ op: "directory", project: id }), { sessions: [], workers: [{ name: "orchestrator-kabir", you: true }] });
    assert.deepEqual(asked.at(-1), { op: "directory" });
    assert.deepEqual(await ok({ op: "factories", project: id }), { status: "ok", factories: [{ id: "atlas", role: "user" }] });
    // Settings sends passive for a local host only.
    const team = await ok<{ status: string; viewer: unknown }>({ op: "team", project: id, factory: "atlas", passive: true });
    assert.deepEqual([team.status, team.viewer], ["ok", { principal: "user:" + KABIR, role: "user" }]);
    const board = await ok<{ tasks: unknown[] }>({ op: "tasks", project: id, factory: "atlas", scope: "open" });
    assert.deepEqual(board.tasks, []);
    const r = await rpc({ op: "events", project: id, session: "s1", after: "" }), read = r.body!.getReader();
    assert.equal(r.headers.get("content-type"), "application/x-ndjson");
    assert.equal(r.headers.get("access-control-allow-origin"), null);
    assert.match(new TextDecoder().decode((await read.read()).value), /live/);
    await read.cancel();
  });

  await test("what is the owner's stays the owner's", async () => {
    assert.equal((await rpc({ op: "stop", project: id, session: "s1" })).status, 403);
    assert.equal((await rpc({ op: "agent-settings", project: id })).status, 403);
    // A page that came through a relay, or a teammate's own browser here, never sees or joins teams of this Mac.
    for (const op of ["join-start", "join-step"]) assert.equal((await rpc({ op, code: codeFor(KABIR), id: "x" }, { "x-loxomi-remote": "1" })).status, op === "join-start" ? 403 : 403);
    const relayed = await (await rpc({ op: "projects" }, { "x-loxomi-remote": "1" })).json() as { id: string }[];
    assert.deepEqual(relayed.map(r => r.id), [localId]);
  });

  await test("a used code is refused in plain words, and joining again as a member needs no code", async () => {
    // A second Mac of the same person: a new list, no sign-in kept.
    process.env.LM_TEAMS_DIR = join(dir, "second");
    failed(await signIn(await ok({ op: "join-start", code: codeFor(RIYA, "sau_used0000") }), RIYA), "enrollment_invalid", /used already.*new code/);
    assert.equal((await signIn(await ok({ op: "join-start", code: codeFor(KABIR, "sau_used0000") }), KABIR)).state, "joined");
    process.env.LM_TEAMS_DIR = teams;
    // A code that names Kabir and holds Riya's one-time code pairs nobody.
    host.reissue("user:" + RIYA);
    credentials.invalidate({ member: "user:" + KABIR, sub: "sub-" + KABIR }, WS);
    failed(await signIn(await ok({ op: "join-start", code: codeFor(KABIR, host.codeOf("user:" + RIYA)) }), KABIR), "enrollment_mismatch", /another person/);
    assert.equal((await signIn(await ok({ op: "join-start", code: codeFor(KABIR, host.reissue("user:" + KABIR)) }), KABIR)).state, "joined");
  });

  await test("a restart keeps the person joined: the sign-in is renewed from the Keychain", async () => {
    dropLive(id);
    const before = google.state.refreshes, asks = google.state.asked.length;
    await Promise.all([1, 2, 3].map(() => ok({ op: "directory", project: id })));
    assert.equal(google.state.refreshes, before + 1, "one renewal for all of them");
    assert.equal(google.state.asked.length, asks);
    assert.deepEqual(await ok({ op: "team-now", project: id }), { state: "ok" });
  });

  await test("a dropped connection says what is wrong and ends by itself", async () => {
    connector.stop();
    assert.match(await no({ op: "directory", project: id }, 503, "owner_offline"), /^Olivia's Mac is off/);
    assert.equal((await ok<TeamNow>({ op: "team-now", project: id })).state, "owner_offline");
    connector = await connect();
    await ok({ op: "directory", project: id });
    assert.deepEqual(await ok({ op: "team-now", project: id }), { state: "ok" });
    cut = true;
    assert.match(await no({ op: "directory", project: id }, 503, "offline"), /^The team can't be reached\./);
    cut = false;
    await ok({ op: "directory", project: id });
    // Google away while the sign-in runs out: nothing is lost, and nobody is asked to sign in.
    dropLive(id);
    google.state.down = true;
    assert.match(await no({ op: "directory", project: id }, 503, "offline"), /internet connection/);
    google.state.down = false;
    await ok({ op: "directory", project: id });
  });

  await test("Google ended the sign-in: the person signs in again without a new code, only as the same account", async () => {
    google.endAll();
    dropLive(id);
    assert.match(await no({ op: "directory", project: id }, 401, "signin_needed"), /Sign in with Google again/);
    failed(await signIn(await ok({ op: "join-again", team: id }), RIYA), "wrong_account", /you joined as kabir/);
    assert.equal((await signIn(await ok({ op: "join-again", team: id }), KABIR)).state, "joined");
    await ok({ op: "directory", project: id });
  });

  await test("an LM.app that is too old for the factory stops with a plain message and keeps the code", async () => {
    assert.ok(TEAM_APP <= TEAM_PROTOCOL, "the connector asks for an app newer than this one");
    const real = globalThis.fetch;
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      const res = await real(url, init);
      return String(init?.body).includes('"session"') && String(url).endsWith("/v1/factory") ? Response.json({ ...await res.json(), app: TEAM_PROTOCOL + 1 }) : res;
    }) as typeof fetch;
    try {
      dropLive(id);
      assert.match(await no({ op: "directory", project: id }, 426, "app_too_old"), /newer LM.*Update LM/);
      failed(await signIn(await ok({ op: "join-start", code: codeFor(RIYA) }), RIYA), "app_too_old", /Your code still works/);
    } finally { globalThis.fetch = real; }
    await ok({ op: "directory", project: id });
  });

  await test("a team that isn't set up for the Mac app is refused before Google opens", async () => {
    const { nativeClientId: _, ...older } = config, was = config, asks = google.state.asked.length;
    config = older;
    assert.match(await no({ op: "join-start", code: codeFor(RIYA) }, 400, "not_set_up"), /Ask the owner to update LM/);
    config = was;
    assert.equal(google.state.asked.length, asks);
  });

  await test("a person's checkout is remembered for the project", () => {
    assert.throws(() => setFolder(id, join(dir, "missing")));
    assert.match(setFolder(id, LOCAL).folder!, /notes$/);
    assert.match(joined(id)!.folder!, /notes$/);
  });

  await test("the owner removes the person: an open chat ends at once, everything is refused, and the reason is said", async () => {
    const r = await rpc({ op: "events", project: id, session: "s1", after: "" }), read = r.body!.getReader();
    await read.read();
    await fetch(host.base + "/factories/atlas/members/x", { method: "GET" });
    credentials.invalidate({ member: "user:" + KABIR, sub: "sub-" + KABIR }, WS);
    let last = "";
    for (;;) { const { value, done } = await read.read(); if (done) break; last += new TextDecoder().decode(value); }
    assert.match(last, /membership_ended/);
    assert.match(await no({ op: "directory", project: id }, 403, "team_ended"), /^Olivia removed you.*new code/);
    const rows = await ok<{ id: string; team?: unknown }[]>({ op: "projects" });
    assert.ok(rows.find(x => x.id === id)?.team, "the row stays, so its window can say why");
    assert.equal(joined(id), null);
    // Asked again, the owner's side still says no.
    assert.equal((await ok<TeamNow>({ op: "team-check", project: id })).state, "team_ended");
    // A new code brings the person back.
    assert.equal((await signIn(await ok({ op: "join-start", code: codeFor(KABIR, host.reissue("user:" + KABIR)) }), KABIR)).state, "joined");
    assert.match(joined(id)!.folder!, /notes$/);
    await ok({ op: "directory", project: id });
  });

  await test("leaving takes the person off the owner's list and everything off this Mac", async () => {
    assert.equal((await rpc({ op: "team-leave", project: id })).status, 400);
    connector.stop();
    await no({ op: "team-leave", project: id, confirm: id }, 503, "owner_offline");
    assert.ok(joined(id), "still joined while the owner's Mac is away");
    connector = await connect();
    assert.deepEqual(await ok({ op: "team-leave", project: id, confirm: id }), { left: true });
    assert.deepEqual((await ok<{ id: string }[]>({ op: "projects" })).map(r => r.id), [localId]);
    assert.deepEqual(readdirSync(teams).filter(n => n.endsWith(".json")), []);
    assert.equal(kept.has(id), false);
    assert.equal((await rpc({ op: "directory", project: id })).status, 404);
    // The host took them off its list: a member's bearer from before is worth nothing.
    failed(await signIn(await ok({ op: "join-start", code: codeFor(KABIR, "sau_used0000") }), KABIR), "enrollment_invalid", /used already/);
  });

  await test("with the owner's Mac away, this Mac can forget the team by itself", async () => {
    assert.equal((await signIn(await ok({ op: "join-start", code: codeFor(RIYA, host.reissue("user:" + RIYA)) }), RIYA)).state, "joined");
    connector.stop();
    assert.deepEqual(await ok({ op: "team-leave", project: id, confirm: id, here: true }), { left: true });
    assert.equal(kept.has(id), false);
    assert.deepEqual((await ok<{ id: string }[]>({ op: "projects" })).map(r => r.id), [localId]);
  });

  await test("without LM.app's folder there are no teams (lm web)", async () => {
    delete process.env.LM_TEAMS_DIR;
    assert.match(await no({ op: "join-start", code: codeFor(RIYA) }, 400, "not_the_app"), /LM app for Mac/);
    process.env.LM_TEAMS_DIR = teams;
    writeFileSync(join(teams, "f".repeat(64) + ".json"), "{}", { mode: 0o600 });
    assert.deepEqual((await ok<{ id: string }[]>({ op: "projects" })).map(r => r.id), [localId], "a damaged file is no team");
  });
} finally { connector.stop(); relay.stop(); page.stop(true); google.stop(); host.server.stop(true); rmSync(dir, { recursive: true, force: true }); }
console.log(passes + " passed");
process.exit(0);

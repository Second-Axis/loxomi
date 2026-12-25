// #1937: the local remote access ops. Owner sessions reach the helpers (fakes, and the real owner.ts and
// connectorConfig.ts on a temp dir), members and relayed requests get 403 for every one, nothing reaches lm,
// none of them is a relayed op, and the hosted bundle's import graph never includes the screen or adapter.
// Synthetic values only. The real helpers run on an explicit temp dir: no real home is read or written.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { bridge } from "./as-owner";
import { projects } from "../lib/projects";
import { Sessions } from "../lib/session";
import { memberQueueOps } from "../lib/tasks-bridge";
import { localHelpers, localValuesPath, remoteLocalOps, setRemoteHelpers, type RemoteHelpers } from "../lib/remote-local";
import { OWNER_OPS, PUBLIC_OPS, REMOTE_OPS, ownerOp, publicOp, relayOp, remoteOp } from "../../../packages/remote/src/policy";
import { requestOwner } from "../../../packages/remote/src/owner";

// The real helpers always get an explicit dir under the repo's test scratch convention (.next/<suite>, ignored,
// removed at the end); the default ~/.loxomi/remote is never used in this file.
const scratch = resolve(import.meta.dir, "../.next/remote-access");
mkdirSync(scratch, { recursive: true });
import { connectorLine, age, minutesLeft, instant } from "../app/remote-access";

async function test(name: string, check: () => void | Promise<void>) { await check(); console.log("PASS", name); }

const OPS = ["remote-connector", "remote-connector-set", "remote-owner", "remote-owner-approve", "remote-owner-revoke", "remote-local", "remote-local-set"] as const;

const [alpha] = projects(JSON.stringify({ Alpha: "/fixtures/alpha" }));
const host = { base: "http://127.0.0.1:4391", token: "owner_remote_fixture_token" };
const lm: string[] = [];
const transport = async (url: string) => { lm.push(url); return Response.json({ factories: [{ id: "software-factory", role: "user" }] }); };
const NOW = Date.now();
const pendingItem = { version: 1, handle: "h_alpha_1", sub: "sub-private-1", hd: "example.test", email: "owner@example.test",
  workspace: alpha.id, at: NOW - 90_000, expiresAt: NOW + 510_000 };
const bindingItem = { version: 1, sub: "sub-private-1", hd: "example.test", email: "owner@example.test", workspaces: [alpha.id],
  approvedAt: NOW, expiresAt: NOW + 30 * 86_400_000 };

const relaySettings = { publicUrl: "https://lm.example.test", host: "127.0.0.1", port: 8787, googleClientId: "1234-fixture.apps.googleusercontent.com",
  workspaceDomain: "", ownerEmail: "owner@example.test" };

type Calls = { op: string; args: unknown[] }[];
function fake(over: Partial<RemoteHelpers> = {}, calls: Calls = []): RemoteHelpers {
  const log = (op: string, value: unknown) => (...args: unknown[]) => { calls.push({ op, args }); return value; };
  return {
    connector: log("connector", { enabled: false, state: "off", secretPath: "/private/connector.secret" }),
    setConnector: (enabled: boolean) => { calls.push({ op: "setConnector", args: [enabled] }); return { enabled, state: enabled ? "starting" : "off" }; },
    ownerState: log("ownerState", { binding: null, pending: pendingItem }),
    approveOwner: log("approveOwner", bindingItem),
    revokeOwner: log("revokeOwner", { binding: null }),
    localRelay: log("localRelay", { on: false, ...relaySettings, secretPath: "/private/connector.secret" }),
    setLocalRelay: log("setLocalRelay", { on: true, ...relaySettings }),
    ...over,
  };
}
async function run(op: string, extra: Record<string, unknown> = {}, cookie = "", store = new Sessions(), headers: Record<string, string> = {}) {
  const res = await bridge(new Request("http://127.0.0.1:3410/api/factory", {
    method: "POST", body: JSON.stringify({ op, project: alpha.id, ...extra }),
    headers: { host: "127.0.0.1:3410", origin: "http://127.0.0.1:3410", "x-factory": "1", "content-type": "application/json", ...(cookie ? { cookie } : {}), ...headers },
  }), (() => { throw new Error("no events"); }) as never, async () => host, () => [alpha], transport as never, store);
  const text = await res.text();
  return { status: res.status, text, json: JSON.parse(text) };
}
const approval = { handle: pendingItem.handle, email: pendingItem.email, workspace: alpha.id };

// Cleanup runs even when a check fails, so no temp dir is left behind.
try {
  await test("owner: remote-connector and remote-connector-set answer locally, contract fields only", async () => {
    const calls: Calls = [];
    setRemoteHelpers(fake({}, calls)); lm.length = 0;
    const read = await run("remote-connector");
    assert.equal(read.status, 200);
    assert.deepEqual(read.json, { enabled: false, state: "off" }, "no extra fields such as paths");
    const on = await run("remote-connector-set", { enabled: true });
    assert.deepEqual(on.json, { enabled: true, state: "starting" });
    assert.deepEqual(calls.find(c => c.op === "setConnector")?.args, [true]);
    assert.equal((await run("remote-connector-set", { enabled: "yes" })).status, 400, "enabled must be a boolean");
    assert.equal((await run("remote-connector-set", { enabled: true, relayUrl: "wss://elsewhere" })).status, 400, "no values from the body");
    assert.equal(lm.length, 0, "never touches lm");
  });

  await test("owner: remote-owner normalises a single pending object to an array and drops private fields", async () => {
    const calls: Calls = [];
    setRemoteHelpers(fake({}, calls));
    const r = await run("remote-owner");
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { binding: null, pending: [{ handle: "h_alpha_1", email: "owner@example.test", workspace: alpha.id,
      at: pendingItem.at, expiresAt: pendingItem.expiresAt }] }, "no check key when absent; no sub or hd");
    assert.deepEqual(calls.find(c => c.op === "ownerState")?.args, [alpha.id], "asks for this workspace");
    setRemoteHelpers(fake({ ownerState: () => ({ binding: bindingItem, pending: null }) }));
    assert.deepEqual((await run("remote-owner")).json, { binding: { email: "owner@example.test", approvedAt: bindingItem.approvedAt,
      expiresAt: bindingItem.expiresAt }, pending: [] });
    setRemoteHelpers(fake({ ownerState: () => ({ binding: null, pending: [{ ...pendingItem, check: "4821" }, { handle: "" }, { ...pendingItem, handle: "h2" }] }) }));
    const list = (await run("remote-owner")).json.pending;
    assert.deepEqual(list.map((p: { handle: string; check?: string }) => [p.handle, p.check]), [["h_alpha_1", "4821"], ["h2", undefined]],
      "an array passes, check kept, malformed items dropped");
  });

  await test("owner: approve sends exactly {handle, email, workspace} and returns {binding}", async () => {
    const calls: Calls = [];
    setRemoteHelpers(fake({}, calls));
    const r = await run("remote-owner-approve", approval);
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { binding: { email: "owner@example.test", approvedAt: bindingItem.approvedAt, expiresAt: bindingItem.expiresAt } });
    assert.deepEqual(calls.find(c => c.op === "approveOwner")?.args, [approval]);
    assert.equal((await run("remote-owner-approve", { ...approval, at: 1 })).status, 400, "no other fields");
    assert.equal((await run("remote-owner-approve", { handle: "h" })).status, 400, "all three are required");
  });

  await test("owner: approve for another workspace is refused as pending_changed before the helper runs", async () => {
    const calls: Calls = [];
    setRemoteHelpers(fake({}, calls));
    const r = await run("remote-owner-approve", { ...approval, workspace: "other-workspace" });
    assert.equal(r.status, 409);
    assert.equal(r.json.code, "pending_changed");
    assert.equal(calls.some(c => c.op === "approveOwner"), false);
  });

  await test("owner: OwnerError 409 pending_changed, 410 pending_expired and 409 busy keep status and code", async () => {
    class OwnerError extends Error { constructor(public status: number, public code: string, msg: string) { super(msg); } }
    for (const [status, code] of [[409, "pending_changed"], [410, "pending_expired"], [409, "busy"]] as const) {
      setRemoteHelpers(fake({ approveOwner: () => { throw new OwnerError(status, code, "detail /Users/private/.loxomi/remote"); } }));
      const r = await run("remote-owner-approve", approval);
      assert.equal(r.status, status, code);
      assert.equal(r.json.code, code);
      assert.ok(!r.text.includes("/Users/private"), "no helper detail");
    }
    setRemoteHelpers(fake({ approveOwner: () => { throw new Error("EACCES: /Users/private/.loxomi/remote/owner.json"); } }));
    const r = await run("remote-owner-approve", approval);
    assert.equal(r.status, 503);
    assert.ok(!r.text.includes("/Users/private"), "file errors are not passed through");
  });

  await test("owner: revoke returns {binding:null}", async () => {
    const calls: Calls = [];
    setRemoteHelpers(fake({}, calls));
    assert.deepEqual((await run("remote-owner-revoke")).json, { binding: null });
    assert.ok(calls.some(c => c.op === "revokeOwner"));
  });

  const body = (op: string) => op === "remote-owner-approve" ? approval : op === "remote-connector-set" ? { enabled: true }
    : op === "remote-local-set" ? { enabled: true, ...relaySettings } : {};
  await test("a relayed request (x-loxomi-remote) gets 403 for every one of these ops, even as owner; no helper runs", async () => {
    const calls: Calls = [];
    setRemoteHelpers(fake({}, calls));
    for (const op of OPS) {
      for (const value of ["1", "0", ""]) {
        const r = await run(op, body(op), "", new Sessions(), { "x-loxomi-remote": value });
        assert.equal(r.status, 403, op + " with x-loxomi-remote: " + JSON.stringify(value));
        assert.equal(r.json.error, "Remote access is managed on this Mac only.");
      }
    }
    assert.equal(calls.length, 0);
    assert.equal((await run("remote-connector")).status, 200, "the plain local request still works");
  });

  // Release audit #3: the checked-in remote.public.json is unconfigured; a deployment's values are in
  // packages/remote/remote.local.json (git-ignored). These tests pass their own values file, never this checkout's.
  const valuesDir = mkdtempSync(join(scratch, "values-"));
  const valuesFile = join(valuesDir, "remote.local.json");
  const fixtureValues = { version: 1, relayUrl: "wss://relay.example.test/v1/connect", connectorId: "home",
    googleClientId: "1234-fixture.apps.googleusercontent.com", workspaceDomain: "example.test" };
  writeFileSync(valuesFile, JSON.stringify(fixtureValues));

  await test("remote.local.json is found from apps/factory-ui (where LM runs next dev) or the repository root", () => {
    const appRoot = resolve(import.meta.dir, "..");
    const want = resolve(appRoot, "../../packages/remote/remote.local.json");
    assert.equal(localValuesPath(appRoot), want);
    assert.equal(localValuesPath(resolve(appRoot, "../..")), want);
    assert.equal(localValuesPath(valuesDir), null, "outside a checkout there is none");
  });

  await test("not configured: turning on says what to add and writes nothing; turning off still works", async () => {
    const dir = mkdtempSync(join(scratch, "unconfigured-"));
    // null: the checked-in remote.public.json alone, which is unconfigured.
    setRemoteHelpers(localHelpers(dir, null)); lm.length = 0;
    const on = await run("remote-connector-set", { enabled: true });
    assert.equal(on.status, 409, on.text);
    assert.equal(on.json.error, "This LM has no relay yet. Turn on “Run the relay on this Mac” below. If your relay runs elsewhere, put its values in packages/remote/remote.local.json.");
    assert.equal(on.json.code, "not_configured");
    assert.equal(existsSync(join(dir, "connector.json")), false, "nothing written");
    const off = await run("remote-connector-set", { enabled: false });
    assert.equal(off.status, 200, off.text);
    assert.deepEqual(off.json, { enabled: false, state: "off", detail: "Remote access is off." });
    // A broken values file is reported with its own sentence.
    const broken = join(mkdtempSync(join(scratch, "values-")), "remote.local.json");
    writeFileSync(broken, "{not json");
    setRemoteHelpers(localHelpers(dir, broken));
    const bad = await run("remote-connector-set", { enabled: true });
    assert.deepEqual([bad.status, bad.json.error], [503, "Remote access settings couldn't be saved on this Mac. remote.local.json is not valid JSON"]);
    assert.equal(lm.length, 0);
  });

  await test("real helpers on a temp dir: fresh config, turn on, a sign-in waits, approve, bound, stale approve, revoke", async () => {
    const dir = mkdtempSync(join(scratch, "remote-"));
    setRemoteHelpers(localHelpers(dir, valuesFile)); lm.length = 0;
    assert.deepEqual((await run("remote-connector")).json, { enabled: false, state: "off", detail: "Remote access is off." });
    assert.deepEqual((await run("remote-owner")).json, { binding: null, pending: [] });
    const on = await run("remote-connector-set", { enabled: true });
    assert.equal(on.status, 200, on.text);
    assert.deepEqual(on.json, { enabled: true, state: "off", detail: "This LM doesn't run the connector yet. Restart LM once to turn it on." },
      "enabled, waiting for an LM restart");
    const saved = JSON.parse(readFileSync(join(dir, "connector.json"), "utf8"));
    assert.deepEqual([saved.enabled, saved.workspaces, saved.relayUrl, saved.connectorId, saved.googleClientId, saved.workspaceDomain],
      [true, [alpha.id], fixtureValues.relayUrl, fixtureValues.connectorId, fixtureValues.googleClientId, fixtureValues.workspaceDomain],
      "this workspace, with the deployment's values file");
    assert.equal(statSync(join(dir, "connector.json")).mode & 0o077, 0, "0600");

    requestOwner({ email: "owner@example.test", sub: "sub-fixture-1", hd: "example.test" }, alpha.id, dir);
    const waiting = (await run("remote-owner")).json;
    assert.equal(waiting.pending.length, 1);
    const [p] = waiting.pending;
    assert.deepEqual([p.email, p.workspace, typeof p.handle, typeof p.check], ["owner@example.test", alpha.id, "string", "string"],
      "the code matching the website comes through");
    assert.equal("sub" in p || "hd" in p, false, "identity internals stay on the Mac");

    const wrong = await run("remote-owner-approve", { handle: p.handle + "x", email: p.email, workspace: p.workspace });
    assert.deepEqual([wrong.status, wrong.json.code], [409, "pending_changed"], "a different handle is refused");
    const ok = await run("remote-owner-approve", { handle: p.handle, email: p.email, workspace: p.workspace });
    assert.equal(ok.status, 200, ok.text);
    assert.equal(ok.json.binding.email, "owner@example.test");
    assert.ok(ok.json.binding.expiresAt > Date.now() + 29 * 86_400_000, "about 30 days");
    const bound = (await run("remote-owner")).json;
    assert.deepEqual([bound.binding?.email, bound.pending], ["owner@example.test", []]);
    const again = await run("remote-owner-approve", { handle: p.handle, email: p.email, workspace: p.workspace });
    assert.deepEqual([again.status, again.json.code], [409, "pending_changed"], "single use");

    assert.deepEqual((await run("remote-owner-revoke")).json, { binding: null });
    assert.deepEqual((await run("remote-owner")).json, { binding: null, pending: [] });
    const off = await run("remote-connector-set", { enabled: false });
    assert.deepEqual([off.json.enabled, off.json.state], [false, "off"]);
    assert.equal(lm.length, 0, "never touches lm");
  });

  await test("relay on this Mac, real helpers on a temp dir: start with the owner's values, the main switch keeps that relay, stop goes back", async () => {
    const dir = mkdtempSync(join(scratch, "relay-"));
    setRemoteHelpers(localHelpers(dir, valuesFile)); lm.length = 0;
    const saved = () => JSON.parse(readFileSync(join(dir, "connector.json"), "utf8"));
    const fresh = await run("remote-local");
    assert.deepEqual(fresh.json, { on: false, publicUrl: "", host: "127.0.0.1", port: 8787, googleClientId: fixtureValues.googleClientId,
      workspaceDomain: "example.test", ownerEmail: "" }, "starts from this copy's own sign-in values");
    assert.equal((await run("remote-connector-set", { enabled: true })).status, 200);
    const before = readFileSync(join(dir, "connector.json"), "utf8");

    for (const [bad, why] of [[{ publicUrl: "http://lm.example.test" }, /https address/], [{ publicUrl: "https://lm.example.test/app" }, /without a path/],
      [{ googleClientId: "nope" }, /OAuth web client ID/], [{ ownerEmail: "" }, /Google account's email/], [{ host: "example.test" }, /IP address/], [{ port: 70000 }, /1–65535/]] as const) {
      const r = await run("remote-local-set", { enabled: true, ...relaySettings, ...bad });
      assert.equal(r.status, 503, JSON.stringify(bad));
      assert.match(r.json.error, why);
    }
    assert.equal(readFileSync(join(dir, "connector.json"), "utf8"), before, "a refused start changes nothing");
    assert.equal((await run("remote-local-set", { enabled: true, ...relaySettings, relayUrl: "wss://elsewhere" })).status, 400, "no other fields");
    assert.equal((await run("remote-local-set", { enabled: true })).status, 400, "all settings are required");

    const on = await run("remote-local-set", { enabled: true, ...relaySettings, publicUrl: "https://lm.example.test/" });
    assert.deepEqual(on.json, { on: true, ...relaySettings });
    assert.deepEqual([saved().relayUrl, saved().local, saved().workspaces, saved().ownerEmail],
      ["ws://127.0.0.1:8787/v1/connect", { publicUrl: "https://lm.example.test", host: "127.0.0.1", port: 8787 }, [alpha.id], "owner@example.test"]);
    assert.equal(statSync(join(dir, "connector.secret")).mode & 0o777, 0o600, "a missing connector secret is created");
    // The main switch turns this relay off and on; it never goes back to the hosted one by itself.
    assert.equal((await run("remote-connector-set", { enabled: false })).json.enabled, false);
    assert.equal((await run("remote-connector-set", { enabled: true })).json.enabled, true);
    assert.equal(saved().relayUrl, "ws://127.0.0.1:8787/v1/connect");
    const off = await run("remote-local-set", { enabled: false });
    assert.deepEqual(off.json, { on: false, ...relaySettings }, "the settings are kept for the next start");
    assert.equal(readFileSync(join(dir, "connector.json"), "utf8"), before, "back to exactly the settings from before");
    assert.equal(lm.length, 0, "never touches lm");
  });

  await test("connector errors: the helper's own sentence is shown, with the home directory masked", async () => {
    // Real helper on a temp dir: an unreadable connector.json makes setConnectorEnabled fail with its own message.
    const dir = mkdtempSync(join(scratch, "bad-"));
    writeFileSync(join(dir, "connector.json"), "{not json", { mode: 0o600 });
    setRemoteHelpers(localHelpers(dir));
    const r = await run("remote-connector-set", { enabled: false });
    assert.equal(r.status, 503);
    assert.match(r.json.error, /^Remote access settings couldn't be saved on this Mac\. \S/, "followed by the helper's sentence");
    // A message naming a path under the home directory is masked (fake helper; nothing is written there).
    setRemoteHelpers(fake({ setConnector: () => { throw new Error("connector.json at " + join(homedir(), ".loxomi/remote") + " is a symlink"); } }));
    const masked = await run("remote-connector-set", { enabled: true });
    assert.equal(masked.json.error, "Remote access settings couldn't be saved on this Mac. connector.json at ~/.loxomi/remote is a symlink");
    // Reads never pass helper text through.
    setRemoteHelpers(fake({ ownerState: () => { throw new Error("EACCES " + homedir()); } }));
    const read = await run("remote-owner");
    assert.deepEqual([read.status, read.json.error], [503, "Remote access settings couldn't be read on this Mac."]);
  });

  await test("members get 403 for every one of these ops; helpers and lm are never called", async () => {
    const calls: Calls = [];
    setRemoteHelpers(fake({}, calls)); lm.length = 0;
    const store = new Sessions();
    const member = store.create({ project: alpha.id, base: host.base, token: "member_remote_fixture_token", principal: "user:kabir", factories: ["software-factory"] });
    for (const op of OPS) {
      const r = await run(op, body(op), "lxf_member=" + member.id, store);
      assert.equal(r.status, 403, op);
      assert.match(r.json.error, /Only the owner can do that/);
    }
    assert.equal(calls.length, 0, "no helper ran");
    assert.equal(lm.length, 0, "nothing reached lm");
    // A signed-out member browser never falls back to the owner path.
    for (const op of OPS) assert.equal((await run(op, {}, "lxf_mode=member", store)).status, 401, op);
    assert.equal(calls.length, 0);
  });

  await test("the ops are in no member or relayed set (packages/remote/src/policy.ts)", () => {
    for (const op of OPS) {
      assert.ok(Object.hasOwn(remoteLocalOps, op), op);
      assert.equal(Object.hasOwn(memberQueueOps, op), false, op + " not a member queue op");
      assert.equal(relayOp(op), false, op + " is never relayed");
      assert.equal(ownerOp(op), false, op + " is not an owner op");
      assert.equal(remoteOp(op) || publicOp(op), false, op + " is not a member or public op");
      assert.equal(OWNER_OPS.has(op) || PUBLIC_OPS.has(op) || REMOTE_OPS.has(op), false, op + " in no op set");
    }
    assert.deepEqual(Object.keys(remoteLocalOps).sort(), [...OPS].sort(), "exactly these ops");
  });

  await test("connector copy: one sentence per state, error detail plain and truncated", () => {
    const line = (state: string, enabled = true, detail?: string) => connectorLine({ enabled, state, ...(detail ? { detail } : {}) });
    assert.equal(line("off", false), "Remote access is off.");
    assert.equal(line("starting"), "Connecting to the website…");
    assert.equal(line("connected"), "Connected. Sign in on the website with Google, then approve the request here.");
    assert.equal(line("cooldown"), "Can't stay connected right now. It retries in a few minutes.");
    assert.equal(line("replaced"), "Another connector is connected for this Mac.");
    assert.equal(line("restarting"), "Reconnecting to the website…");
    assert.equal(line("locked"), "Another Loxomi on this Mac is handling remote access.");
    assert.equal(line("error", true, "relay refused the hello."), "Remote access hit a problem: relay refused the hello.");
    const long = line("error", true, "x".repeat(500) + "\n<b>tag</b>");
    assert.ok(long.length < 240 && long.endsWith("….") && long.startsWith("Remote access hit a problem: "), long);
    assert.equal(line("unknown", true), "Remote access is on. Status isn't available on this LM yet.");
    assert.equal(line("unknown", false), "Remote access is off.");
    assert.equal(line("warp-drive"), "Remote access state: warp-drive.");
    assert.equal(line("off", true, "This LM doesn't run the connector yet. Restart LM once to turn it on."),
      "This LM doesn't run the connector yet. Restart LM once to turn it on.", "the host's detail is shown as given");
    assert.equal(line("cooldown", true, "Relay limit reached; retrying at 06:20"), "Relay limit reached; retrying at 06:20.");
    assert.equal(age(30_000), "less than a minute");
    assert.equal(age(90_000), "1 minute");
    assert.equal(age(7 * 60_000), "7 minutes");
    assert.equal(minutesLeft(510_000), 9);
    assert.equal(minutesLeft(-5), 1);
    assert.equal(instant(1_700_000_000), 1_700_000_000_000, "epoch seconds");
    assert.equal(instant(1_700_000_000_000), 1_700_000_000_000, "epoch ms");
    assert.equal(instant("2026-12-14T06:00:00.000Z"), Date.parse("2026-12-14T06:00:00.000Z"));
  });

  // The hosted build (packages/remote/scripts/bundle-hosted.ts, board-ui #1886) is the authoritative gate: it aliases
  // app/remote-access to a null component, refuses lib/remote-local and exits 1 if app.js contains any local-only
  // marker. The script runs a build on import, so its source text is read here.
  const app = resolve(import.meta.dir, "..");
  const remote = resolve(app, "../../packages/remote");
  const hostedEntry = join(remote, "hosted/main.tsx");
  const script = readFileSync(join(remote, "scripts/bundle-hosted.ts"), "utf8");
  const literal = (name: string) => {
    const m = script.match(new RegExp("const " + name + " = /(.+)/;"));
    assert.ok(m, "bundle-hosted.ts defines " + name);
    return new RegExp(m[1]);
  };
  const localOnly = literal("localOnly"), forbidden = literal("forbidden");

  await test("bundle-hosted.ts aliases app/remote-access to the null stub, refuses lib/remote-local and fails on the 4 markers", () => {
    for (const path of [join(app, "app/remote-access.tsx"), join(app, "app/remote-access"), "@factory-ui/app/remote-access"])
      assert.ok(localOnly.test(path), "localOnly matches " + path);
    for (const path of [join(app, "app/remote-accessory.tsx"), join(app, "app/settings.tsx"), join(app, "lib/remote-local.ts")])
      assert.equal(localOnly.test(path), false, "localOnly leaves " + path);
    assert.ok(/if \(localOnly\.test\(hit\)\) return \{ path: join\(hosted, "remote-access-null\.tsx"\) \}/.test(script), "relative imports resolve to the stub");
    assert.ok(/inside\(target, ui\) && localOnly\.test\(target\)\) return \{ path: join\(hosted, "remote-access-null\.tsx"\) \}/.test(script),
      "@factory-ui imports resolve to the stub");
    assert.match(readFileSync(join(remote, "hosted/remote-access-null.tsx"), "utf8"), /export default function \w+\(\)(?:: null)? \{ return null; \}/,
      "the stub renders nothing and imports nothing");
    assert.doesNotMatch(readFileSync(join(remote, "hosted/remote-access-null.tsx"), "utf8"), /^import /m);
    assert.ok(forbidden.test(join(app, "lib/remote-local.ts")) && forbidden.test(join(app, "lib/bridge.ts")), "remote-local and bridge are refused");
    const leaked = script.match(/const leaked = \[([^\]]+)\]/);
    assert.ok(leaked, "bundle-hosted.ts lists leak markers");
    const markers = [...leaked[1].matchAll(/"([^"]+)"/g)].map(m => m[1]);
    for (const marker of ["remote-owner", "remote-connector", "Turn on remote access for this Mac", "remote-local"])
      assert.ok(markers.includes(marker), "leak marker " + marker);
    assert.match(script, /if \(leaked\.length\) \{[^}]*process\.exit\(1\)/, "the build exits 1 on a leak");
    // The markers are real strings of the local-only code, so the scan can actually find them.
    const screen = readFileSync(join(app, "app/remote-access.tsx"), "utf8"), adapter = readFileSync(join(app, "lib/remote-local.ts"), "utf8");
    assert.ok(screen.includes("Turn on remote access for this Mac") && screen.includes('"remote-owner') && screen.includes('"remote-connector'));
    assert.ok(adapter.includes('"remote-owner') && adapter.includes('"remote-connector'));
  });

  // Static and dynamic imports, resolved like the hosted build (@factory-ui and @/ → this app). A module the
  // build aliases to the stub (localOnly) is a leaf: recorded, never followed.
  function closure(entry: string) {
    const seen = new Set<string>(), stubbed = new Set<string>(), queue = [entry];
    while (queue.length) {
      const file = queue.pop()!;
      if (seen.has(file)) continue;
      seen.add(file);
      const source = readFileSync(file, "utf8");
      for (const [, spec] of source.matchAll(/(?:from\s+|import\s*\(\s*|import\s+)["']([^"']+)["']/g)) {
        const base = spec.startsWith("@factory-ui/") ? join(app, spec.slice(12)) : spec.startsWith("@/") ? join(app, spec.slice(2))
          : spec.startsWith(".") ? resolve(dirname(file), spec) : null;
        if (!base) continue;
        const hit = [base, base + ".ts", base + ".tsx", join(base, "index.ts"), join(base, "index.tsx")].find(p => existsSync(p) && statSync(p).isFile());
        if (!hit || !/\.(ts|tsx)$/.test(hit)) continue;
        if (localOnly.test(hit)) { stubbed.add(hit); continue; }
        queue.push(hit);
      }
    }
    return { seen, stubbed };
  }

  await test("the hosted graph reaches remote-access only as the stubbed leaf; nothing reaches the adapter or helpers", () => {
    const { seen, stubbed } = closure(hostedEntry);
    assert.ok(seen.has(join(app, "app/member.tsx")) && seen.has(join(app, "app/settings.tsx")), "the walk reaches member.tsx and settings.tsx");
    assert.equal(seen.has(join(app, "app/remote-access.tsx")), false, "remote-access.tsx is never followed");
    for (const leak of [join(app, "lib/remote-local.ts"), join(remote, "src/owner.ts"), join(remote, "src/connectorConfig.ts")])
      assert.equal(seen.has(leak), false, leak + " not in the hosted graph");
    // Today the owner Page (app/page.tsx) is in the hosted graph, and its import is the one the alias stubs.
    if (seen.has(join(app, "app/page.tsx"))) assert.deepEqual([...stubbed], [join(app, "app/remote-access.tsx")], "only the aliased import");
    const member = closure(join(app, "app/member.tsx"));
    assert.equal(member.seen.has(join(app, "app/remote-access.tsx")) || member.stubbed.size > 0, false, "member mode never imports it");
    const page = closure(join(app, "app/page.tsx"));
    assert.ok(page.stubbed.has(join(app, "app/remote-access.tsx")), "the owner page does mount it");
  });

} finally {
  setRemoteHelpers(fake());
  rmSync(scratch, { recursive: true, force: true });
}

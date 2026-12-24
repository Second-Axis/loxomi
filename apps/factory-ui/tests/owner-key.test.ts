import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bridge, memberSessionOps, relayedOwner, usageSigninOps } from "../lib/bridge";
import { CODE_MS, KEY_HEADER, OPEN_HINT, OwnerKeys, openUrl, ownerCookie, type OwnerKey } from "../lib/owner-keys";
import { projects } from "../lib/projects";
import { Sessions } from "../lib/session";

async function test(name: string, check: () => void | Promise<void>) { await check(); console.log("PASS", name); }

const dir = join(mkdtempSync(join(tmpdir(), "lm-owner-key-")), "web-keys");
process.on("exit", () => rmSync(join(dir, ".."), { recursive: true, force: true }));
let now = Date.UTC(2026, 11, 23);
const keys = new OwnerKeys(dir, () => now);
const store = new Sessions();
const [project] = projects(JSON.stringify({ Alpha: "/fixtures/alpha" }));
let hostCalls = 0, lookups = 0;
const transport = async (url: string) => { hostCalls++; return Response.json(url.endsWith("/agents") ? [] : { sessions: [], sessionId: "s1", role: "owner", streams: [] }); };
type Sent = { cookie?: string; page?: string; headers?: Record<string, string> };
const both = (key: OwnerKey, port = 3410): Sent => ({ cookie: ownerCookie(port) + "=" + key.cookie, page: key.page });
async function ask(body: Record<string, unknown>, from: Sent = {}, sockets?: unknown) {
  const res = await bridge(new Request("http://127.0.0.1:3410/api/factory", { method: "POST", body: JSON.stringify(body), headers: {
    host: "127.0.0.1:3410", origin: "http://127.0.0.1:3410", "x-factory": "1", "content-type": "application/json",
    ...(from.cookie ? { cookie: from.cookie } : {}), ...(from.page ? { [KEY_HEADER]: from.page } : {}), ...from.headers,
  } }), (sockets ?? (() => { throw new Error("no sockets"); })) as never, async () => { lookups++; return { base: "http://127.0.0.1:4101", token: "owner_fixture" }; }, () => [project!], transport as never, store, keys);
  return { status: res.status, cookies: res.headers.getSetCookie(), res };
}
const json = async (r: { res: Response }) => await r.res.json() as Record<string, unknown>;

await test("the disk holds only hashes, in files that only this user can read", () => {
  const key = keys.issue(3410), code = keys.code(3410);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  const names = readdirSync(dir);
  assert.equal(names.length, 2);
  for (const name of names) {
    assert.match(name, /^(key|code)-[0-9a-f]{64}\.json$/);
    assert.equal(statSync(join(dir, name)).mode & 0o777, 0o600);
    const all = name + readFileSync(join(dir, name), "utf8");
    for (const value of [key.cookie, key.page, code]) assert.ok(!all.includes(value), "a usable value is on disk");
    // What the disk holds is no key either.
    const hash = name.replace(/^\w+-|\.json$/g, "");
    assert.equal(keys.valid({ cookie: hash, page: key.page }, 3410), false);
    assert.equal(keys.redeem(hash, 3410), undefined);
  }
  keys.revokeAll();
});

await test("a key needs both halves of the same key, on the port it was made for", () => {
  const a = keys.issue(3410), b = keys.issue(3410);
  assert.equal(keys.valid(a, 3410), true);
  assert.equal(keys.valid({ cookie: a.cookie }, 3410), false);
  assert.equal(keys.valid({ page: a.page }, 3410), false);
  assert.equal(keys.valid({ cookie: a.cookie, page: b.page }, 3410), false);
  assert.equal(keys.valid({ cookie: a.page, page: a.cookie }, 3410), false);
  assert.equal(keys.valid(a, 3430), false);
  assert.equal(keys.valid({ cookie: "../../x", page: a.page }, 3410), false);
  keys.revoke(a);
  assert.deepEqual([keys.valid(a, 3410), keys.valid(b, 3410)], [false, true]);
  assert.equal(keys.revokeAll(), 1);
  assert.equal(keys.valid(b, 3410), false);
});

await test("a record that another user could have written or read counts for nothing", () => {
  const key = keys.issue(3410);
  chmodSync(join(dir, readdirSync(dir)[0]!), 0o644);
  assert.equal(keys.valid(key, 3410), false);
  keys.revokeAll();
});

await test("a code works once, for two minutes, on its own port", () => {
  const once = keys.code(3410);
  assert.ok(keys.redeem(once, 3410));
  assert.equal(keys.redeem(once, 3410), undefined);
  const late = keys.code(3410);
  now += CODE_MS;
  assert.equal(keys.redeem(late, 3410), undefined);
  const elsewhere = keys.code(3430);
  assert.equal(keys.redeem(elsewhere, 3410), undefined);
  assert.equal(keys.redeem(elsewhere, 3430), undefined, "spent by the wrong page");
  assert.equal(openUrl(3410, "x"), "http://127.0.0.1:3410/#open=x");
  keys.revokeAll();
});

const key = keys.issue(3410);
const source = ["bridge", "settings", "remote-local"].map(name => readFileSync(join(import.meta.dir, "../lib", name + ".ts"), "utf8")).join("\n");
// Every op the page knows: the allowlists' keys, and each op bridge.ts compares by name.
const ops = [...new Set([...source.matchAll(/(?:^|[{,])\s*"?([a-z][a-z-]*)"?: \[/gm), ...source.matchAll(/body\.op === "([a-z-]+)"/g)].map(m => m[1]!)
  .concat(Object.keys(memberSessionOps), Object.keys(usageSigninOps), ["projects", "directory", "detail", "send", "resolve", "events", "capacity", "member-set", "remote-owner"]))]
  .filter(op => !["session", "open", "sign-in", "sign-out"].includes(op));

await test("without the key no op reads, writes or approves anything: " + ops.length + " ops, five callers, no host call", async () => {
  assert.ok(ops.length > 40, ops.join(" "));
  const callers: Record<string, Sent> = {
    nothing: {},
    "the cookie alone": { cookie: both(key).cookie! },
    "the page half alone": { page: key.page },
    "a made-up cookie": { cookie: ownerCookie(3410) + "=" + "A".repeat(43), page: "A".repeat(43) },
    "a relayed request's mark": { headers: { "x-loxomi-remote": "1" } },
  };
  hostCalls = lookups = 0;
  for (const [caller, from] of Object.entries(callers)) for (const op of ops) {
    const r = await ask({ op, project: project!.id, session: "s", id: "a", resolution: "approved", text: "hi" }, from);
    assert.deepEqual([caller, op, r.status, await json(r)], [caller, op, 401, { error: OPEN_HINT, code: "signed_out" }]);
  }
  assert.deepEqual([hostCalls, lookups], [0, 0]);
  assert.equal((await ask({ op: "projects" }, both(key))).status, 200);
  assert.equal((await ask({ op: "directory", project: project!.id }, both(key))).status, 200);
});

await test("a page on another port replays all a browser sends it, with every header set: 401", async () => {
  // A browser sends 127.0.0.1's cookies to every port. The page half never leaves the page's own origin.
  const r = await ask({ op: "directory", project: project!.id }, { cookie: both(key).cookie!, headers: { "x-factory-key": "", referer: "http://127.0.0.1:3410/", "sec-fetch-site": "same-origin" } });
  assert.equal(r.status, 401);
  assert.deepEqual(await json(await ask({ op: "session" }, { cookie: both(key).cookie! })), { mode: "signed-out", reason: OPEN_HINT });
});

await test("Host, Origin and x-factory are still checked for a request with a key", async () => {
  for (const headers of [{ origin: "http://127.0.0.1:5173" }, { host: "evil.example" }, { "x-factory": "0" }])
    assert.equal((await ask({ op: "projects" }, { ...both(key), headers })).status, 403);
});

await test("opening: a code becomes an HttpOnly cookie and the page's half; again or late gets the sentence", async () => {
  const code = keys.code(3410), r = await ask({ op: "open", code }), body = await json(r);
  assert.equal(r.status, 200);
  assert.equal(body.mode, "owner");
  const cookie = r.cookies.find(c => c.startsWith("lxf_owner_3410="))!;
  for (const part of ["HttpOnly", "SameSite=Strict", "Path=/api/factory", "Max-Age=34560000"]) assert.ok(cookie.includes(part), part);
  assert.ok(!JSON.stringify(body).includes(/=([^;]+)/.exec(cookie)![1]!), "the cookie's half is in no answer");
  const opened: Sent = { cookie: cookie.split(";")[0]!, page: String(body.key) };
  assert.equal((await ask({ op: "projects" }, opened)).status, 200);
  // Each visit starts the cookie's time again.
  assert.equal((await ask({ op: "session" }, opened)).cookies[0]!.split(";")[0], opened.cookie);
  const again = await ask({ op: "open", code });
  assert.deepEqual([again.status, (await json(again)).error, again.cookies], [401, "That address was used already or ran out. " + OPEN_HINT, []]);
  // Another opening in a browser that is open already spends the code and keeps the key.
  const second = await ask({ op: "open", code: keys.code(3410) }, opened);
  assert.deepEqual(await json(second), { mode: "owner" });
  assert.equal(second.cookies[0]!.split(";")[0], opened.cookie);
  // A new server process reads the same records: signed in across restarts.
  assert.equal(new OwnerKeys(dir, () => now).valid({ cookie: opened.cookie!.split("=")[1]!, page: opened.page! }, 3410), true);
  // Signing out ends this browser's key and no other.
  assert.match((await ask({ op: "sign-out" }, opened)).cookies[0]!, /^lxf_owner_3410=; .*Max-Age=0/);
  assert.equal((await ask({ op: "projects" }, opened)).status, 401);
  assert.equal((await ask({ op: "projects" }, both(key))).status, 200);
});

await test("a live chat ends for a browser that was signed out", async () => {
  const own = keys.issue(3410);
  const socket = { closed: false, close() { this.closed = true; }, onmessage: null as ((e: { data: unknown }) => void) | null, onerror: null, onclose: null };
  const r = await ask({ op: "events", project: project!.id, session: "s1" }, both(own), () => socket);
  assert.equal(r.status, 200);
  const event = (id: string) => ({ data: JSON.stringify({ type: "event", event: { id, ts: 1, sessionId: "s1", kind: "message.agent", streamId: "m", author: { kind: "agent", id: "a" }, payload: "text " + id } }) });
  socket.onmessage!(event("one"));
  keys.revoke(own);
  socket.onmessage!(event("two"));
  const text = await r.res.text();
  assert.ok(text.includes("text one") && !text.includes("text two"));
  assert.equal(socket.closed, true);
});

await test("the connector's own call needs no key, and refuses a request that isn't a relayed one", async () => {
  const send = (headers: Record<string, string>) => relayedOwner(new Request("http://127.0.0.1:3410/api/factory", { method: "POST", body: JSON.stringify({ op: "directory", project: project!.id }),
    headers: { host: "127.0.0.1:3410", origin: "http://127.0.0.1:3410", "x-factory": "1", "content-type": "application/json", ...headers } }),
    (() => { throw new Error("no sockets"); }) as never, async () => ({ base: "http://127.0.0.1:4101", token: "owner_fixture" }), () => [project!], transport as never);
  assert.equal((await send({ "x-loxomi-remote": "1" })).status, 200);
  assert.equal((await send({})).status, 403);
});

await test("a teammate's sign-in needs its page's half too: lxf_member alone, as every port of 127.0.0.1 gets it, is 401 for every op", async () => {
  const signIn = async (who: string) => {
    const r = await bridge(new Request("http://127.0.0.1:3410/api/factory", { method: "POST", body: JSON.stringify({ op: "sign-in", project: project!.id, enrollmentToken: "one-time-code" }),
      headers: { host: "127.0.0.1:3410", origin: "http://127.0.0.1:3410", "x-factory": "1", "content-type": "application/json" } }),
      (() => { throw new Error("no sockets"); }) as never, async () => ({ base: "http://127.0.0.1:4101", token: "owner_fixture" }), () => [project!],
      (async (url: string) => Response.json(url.endsWith("/auth") ? { token: "sah_" + who.repeat(8), principal: "user:" + who } : { factories: [{ id: "f1", name: "F", role: "user" }] })) as never, store, keys);
    const body = await r.json() as { mode: string; key: string }, cookie = r.headers.getSetCookie().map(c => c.split(";")[0]!).filter(c => !c.endsWith("=")).join("; ");
    assert.deepEqual([r.status, body.mode], [200, "member"], JSON.stringify(body));
    assert.match(body.key, /^[A-Za-z0-9_-]{43}$/);
    assert.ok(!cookie.includes(body.key), "the page's half is in no cookie");
    return { cookie, page: body.key };
  };
  const kabir = await signIn("kabir"), riya = await signIn("riya");
  assert.deepEqual(await json(await ask({ op: "session" }, kabir)), { mode: "member", principal: "user:kabir", project: project!.id });
  assert.equal((await ask({ op: "directory", project: project!.id }, kabir)).status, 200);
  hostCalls = lookups = 0;
  const replays: Record<string, Sent> = {
    "the cookie alone": { cookie: kabir.cookie },
    "the cookie and the headers a browser adds": { cookie: kabir.cookie, headers: { referer: "http://127.0.0.1:3410/", "sec-fetch-site": "same-origin" } },
    "the cookie with a made-up half": { cookie: kabir.cookie, page: "A".repeat(43) },
    "the cookie with another teammate's half": { cookie: kabir.cookie, page: riya.page },
    "the cookie with the owner's half": { cookie: kabir.cookie, page: key.page },
    "the page's half alone": { page: kabir.page },
  };
  for (const [caller, from] of Object.entries(replays)) for (const op of ops) {
    const r = await ask({ op, project: project!.id, session: "s", id: "a", resolution: "approved", text: "hi" }, from);
    assert.deepEqual([caller, op, r.status, (await json(r)).code], [caller, op, 401, "signed_out"]);
  }
  assert.deepEqual([hostCalls, lookups], [0, 0]);
  // A replayed cookie can't sign them out either.
  await ask({ op: "sign-out" }, { cookie: kabir.cookie });
  assert.equal((await ask({ op: "directory", project: project!.id }, kabir)).status, 200);
  await ask({ op: "sign-out" }, kabir);
  assert.equal((await ask({ op: "directory", project: project!.id }, kabir)).status, 401);
});

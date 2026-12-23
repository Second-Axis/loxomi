// Task 180: the bridge's `host-stats` op, the relay/connector op gate for it, and the footer's number format.
// The op reads the LM host's GET /host/stats with the owner bearer and keeps numbers only; a host without the
// route answers { status:"unsupported" }; a member sign-in never reaches it. Synthetic host only.
import assert from "node:assert/strict";
import { bridge } from "../lib/bridge";
import { projects } from "../lib/projects";
import { Sessions, signedIn } from "../lib/session";
import { cpuText, gigabytes, hostStatsView, memoryText } from "../lib/host-stats";
import { OWNER_OPS, REMOTE_OPS, ownerOp, relayOp, remoteOp } from "../../../packages/remote/src/policy";

let failures = 0, passes = 0;
async function test(name: string, check: () => Promise<void> | void) {
  try { await check(); passes++; console.log("PASS", name); }
  catch (e) { failures++; console.log("FAIL", name, "\n  ", (e as Error).stack?.split("\n").slice(0, 6).join("\n   ")); }
}

const [alpha, beta] = projects(JSON.stringify({ Alpha: "/fixtures/alpha", Beta: "/fixtures/beta" }));
const OWNER = "sah_owner_host_stats_fixture", OLD = "sah_old_host_fixture", MEMBER = "sah_member_host_stats_fixture";
const GiB = 1024 ** 3;
const calls: { path: string; method: string; auth: string | null }[] = [];
let reply: unknown = {
  cpu: { percent: 23.44, cores: 14 },
  memory: { used: Math.round(18.2 * GiB), total: 36 * GiB, percent: 50.6, method: "app-wired-compressed" },
  at: 1, processes: ["secret-app"], path: "/Users/someone/private", token: OWNER,
};
async function transport(url: string, init: RequestInit) {
  const req = new Request(url, init), u = new URL(req.url), auth = req.headers.get("authorization");
  calls.push({ path: u.pathname, method: req.method, auth });
  if (auth === "Bearer " + OLD) return Response.json({ error: "not found" }, { status: 404 }); // a host before task 180
  if (auth !== "Bearer " + OWNER) return Response.json({ error: "Owner required" }, { status: 403 });
  if (u.pathname === "/host/stats" && req.method === "GET") return Response.json(reply);
  return Response.json({ error: "not found" }, { status: 404 });
}
const hosts: Record<string, string> = { [alpha.id]: OWNER, [beta.id]: OLD };
const store = new Sessions();
async function run(body: Record<string, unknown>, headers: Record<string, string> = {}) {
  const res = await bridge(new Request("http://127.0.0.1:3410/api/factory", {
    method: "POST", body: JSON.stringify({ op: "host-stats", project: alpha.id, ...body }),
    headers: { host: "127.0.0.1:3410", origin: "http://127.0.0.1:3410", "x-factory": "1", "content-type": "application/json", ...headers },
  }), () => { throw new Error("no sockets"); }, async p => ({ base: "http://127.0.0.1:4310", token: hosts[p.id]! }),
  () => [alpha, beta], transport, store);
  const text = await res.text();
  return { status: res.status, text, json: JSON.parse(text) };
}

await test("the owner gets the host's numbers and nothing else, read with GET and the owner bearer", async () => {
  calls.length = 0;
  const r = await run({});
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { status: "ok", cpu: { percent: 23.4, cores: 14 },
    memory: { used: Math.round(18.2 * GiB), total: 36 * GiB, percent: 50.6, method: "app-wired-compressed" } });
  assert.deepEqual(calls, [{ path: "/host/stats", method: "GET", auth: "Bearer " + OWNER }]);
  for (const leak of [OWNER, "secret-app", "/Users/someone", "processes"]) assert.ok(!r.text.includes(leak), leak);
});

await test("a host without the route answers unsupported, so the footer hides the numbers", async () => {
  const r = await run({ project: beta.id });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { status: "unsupported" });
});

await test("malformed host numbers become null, never a wrong reading", async () => {
  reply = { cpu: { percent: 140, cores: 14 }, memory: { used: 40 * GiB, total: 36 * GiB, method: "app-wired-compressed" } };
  assert.deepEqual((await run({})).json, { status: "ok", cpu: null, memory: null });
  reply = { cpu: { percent: "12", cores: 0 }, memory: { used: 1, total: 2, method: "made-up" } };
  assert.deepEqual((await run({})).json, { status: "ok", cpu: null, memory: null });
  reply = "nonsense";
  assert.deepEqual((await run({})).json, { status: "ok", cpu: null, memory: null });
  assert.deepEqual(hostStatsView({ cpu: { percent: 0, cores: 2 }, memory: { used: 0, total: 8 * GiB, method: "total-minus-available" } }),
    { status: "ok", cpu: { percent: 0, cores: 2 }, memory: { used: 0, total: 8 * GiB, percent: 0, method: "total-minus-available" } });
});

await test("unexpected fields are refused before the host is asked", async () => {
  calls.length = 0;
  const r = await run({ session: "s_1" });
  assert.equal(r.status, 400);
  assert.deepEqual(calls, []);
});

await test("a member sign-in never reaches the host's stats", async () => {
  calls.length = 0;
  const session = store.create({ project: alpha.id, base: "http://127.0.0.1:4310", token: MEMBER, principal: "user:kabir", factories: ["software-factory"] });
  const cookie = signedIn(session).map(c => c.split(";")[0]).join("; ");
  const r = await run({}, { cookie });
  assert.equal(r.status, 403);
  assert.deepEqual(calls, [], "refused at the member allowlist, before any host call");
});

await test("the op is an owner op the relay and connector pass, and never a member op", () => {
  assert.equal(OWNER_OPS.has("host-stats"), true);
  assert.equal(ownerOp("host-stats"), true);
  assert.equal(relayOp("host-stats"), true);
  assert.equal(remoteOp("host-stats") || REMOTE_OPS.has("host-stats"), false);
});

await test("the footer's numbers read like Activity Monitor's", () => {
  assert.equal(cpuText({ percent: 23.4, cores: 14 }), "23%");
  assert.equal(cpuText({ percent: 99.6, cores: 14 }), "100%");
  assert.equal(memoryText({ used: Math.round(18.2 * GiB), total: 36 * GiB, percent: 50.6, method: "app-wired-compressed" }), "18.2/36 GB");
  assert.equal(memoryText({ used: 3 * GiB, total: 7.6 * GiB, percent: 39, method: "total-minus-available" }), "3.0/7.6 GB");
  assert.equal(gigabytes(128 * GiB), "128");
});

console.log(`${passes} passed, ${failures} failed`);
if (failures) process.exit(1);

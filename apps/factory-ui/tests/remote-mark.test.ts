// #1828 r44 (#2442 r12/r13): a request the connector relayed (x-loxomi-remote, any value) marks every host API request
// the bridge makes for it with x-loxomi-remote: 1, always that value, so the host can narrow its answer. Unmarked
// requests reach the host without it. The bridge runs against a fake host that records each request's headers.
// Synthetic ids and tokens only; no host is reached.
import assert from "node:assert/strict";
import { bridge } from "../lib/bridge";
import { projects } from "../lib/projects";
import { Sessions } from "../lib/session";

async function test(name: string, check: () => Promise<void>) { await check(); console.log("PASS", name); }

const [alpha] = projects(JSON.stringify({ Alpha: "/fixtures/alpha" }));
const host = { base: "http://127.0.0.1:4391", token: "owner_mark_fixture_token" };
type Seen = { method: string; path: string; mark: string | null; auth: string | null };
const seen: Seen[] = [];
const ACC = "acc_00000000000000d1";
const transport = async (url: string, init: RequestInit) => {
  const target = new URL(url), headers = new Headers(init.headers);
  seen.push({ method: String(init.method), path: target.pathname + target.search, mark: headers.get("x-loxomi-remote"), auth: headers.get("authorization") });
  if (target.pathname.endsWith("/team")) return Response.json({ factory: "software-factory", viewer: { principal: "user:owner", role: "owner" }, accounts: [] });
  if (target.pathname.endsWith("/refresh")) return Response.json({ account: { id: ACC, provider: "codex", label: "codex-one", holder: "user:owner",
    mine: true, source: "codex-login", state: "connected", pool: { eligible: true }, canDisconnect: false, canRefresh: true, windows: null, checkedAt: null } });
  if (target.pathname === "/sessions") return Response.json({ sessions: [] });
  if (target.pathname === "/agents") return Response.json([]);
  return Response.json({ error: "unexpected" }, { status: 500 });
};
async function run(op: string, extra: Record<string, unknown>, headers: Record<string, string> = {}, cookie = "", store = new Sessions()) {
  const res = await bridge(new Request("http://127.0.0.1:3410/api/factory", {
    method: "POST", body: JSON.stringify({ op, project: alpha.id, ...extra }),
    headers: { host: "127.0.0.1:3410", origin: "http://127.0.0.1:3410", "x-factory": "1", "content-type": "application/json",
      ...(cookie ? { cookie } : {}), ...headers },
  }), (() => { throw new Error("no events"); }) as never, async () => host, () => [alpha], transport as never, store);
  return res.status;
}
const calls: [string, Record<string, unknown>, string][] = [
  ["team", { factory: "software-factory", open: true }, "/factories/software-factory/team?open=1"],
  ["account-refresh", { factory: "software-factory", id: ACC }, "/factories/software-factory/accounts/" + ACC + "/refresh"],
  ["directory", {}, "/sessions"],
];

try {
  await test("a relayed request marks every host request made for it with x-loxomi-remote: 1 (team open, account-refresh, directory)", async () => {
    for (const incoming of ["1", "yes-please", ""]) for (const [op, extra, path] of calls) {
      seen.length = 0;
      assert.equal(await run(op, extra, { "x-loxomi-remote": incoming }), 200, op);
      assert.ok(seen.some(s => s.path === path), op + " reached " + path);
      assert.ok(seen.length > 0 && seen.every(s => s.mark === "1"), op + " (incoming " + JSON.stringify(incoming) + "): " + JSON.stringify(seen.map(s => [s.path, s.mark])));
      assert.ok(seen.every(s => s.auth === "Bearer " + host.token), "the owner bearer is unchanged");
    }
  });

  await test("an unmarked request reaches the host without the header", async () => {
    for (const [op, extra, path] of calls) {
      seen.length = 0;
      assert.equal(await run(op, extra), 200, op);
      assert.ok(seen.some(s => s.path === path), op);
      assert.ok(seen.every(s => s.mark === null), op + ": " + JSON.stringify(seen.map(s => [s.path, s.mark])));
    }
  });

  await test("a relayed member request is marked too; an unmarked one isn't", async () => {
    const store = new Sessions();
    const m = store.create({ project: alpha.id, base: host.base, token: "member_mark_fixture_token", principal: "user:mira", factories: ["software-factory"] });
    seen.length = 0;
    assert.equal(await run("team", { factory: "software-factory" }, { "x-loxomi-remote": "1" }, "lxf_member=" + m.id, store), 200);
    assert.ok(seen.length === 1 && seen[0].mark === "1" && seen[0].auth === "Bearer member_mark_fixture_token");
    seen.length = 0;
    assert.equal(await run("team", { factory: "software-factory" }, {}, "lxf_member=" + m.id, store), 200);
    assert.ok(seen.length === 1 && seen[0].mark === null);
  });
} catch (error) {
  console.error(error);
  process.exit(1);
}

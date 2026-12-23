// Task 120: a project on an SSH machine shows in this Mac's own web app. Its list entry is {machine, path}; the app
// gives it the id sha256("lm-machine\n" + machine + "\n" + path) (packages/cli/src/machines/contract.ts
// remoteProjectId), never sends its path to the browser, reaches its host through the machine's link
// (POST /host on ~/.loxomi/machines/run/<machine>.sock), and treats it as remote: every host request is marked
// x-loxomi-remote: 1 and this-Mac-only ops are refused. A fake link and a fake host; synthetic ids and tokens only.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { bridge } from "../lib/bridge";
import { connection, Failure, machineProjectId, projects } from "../lib/projects";
import { Sessions } from "../lib/session";

async function test(name: string, check: () => Promise<void>) { await check(); console.log("PASS", name); }
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
// A short scratch HOME: unix socket paths are at most 104 bytes on macOS. Never the real home.
const home = mkdtempSync("/tmp/lmfu-");
process.env.HOME = home;

try {
  await test("a {machine, path} entry lists with the machine's id and name and no path; local entries are unchanged", async () => {
    const list = projects(JSON.stringify({ "demo — Box": { machine: "box-1", path: "/home/lm/projects/demo" }, Alpha: "/fixtures/alpha" }));
    assert.deepEqual(list, [
      { id: sha("lm-machine\nbox-1\n/home/lm/projects/demo"), name: "demo — Box", machine: "box-1" },
      { id: sha("/fixtures/alpha"), name: "Alpha" },
    ]);
    assert.equal(machineProjectId("box-1", "/home/lm/projects/demo"), list[0].id);
    assert.ok(!JSON.stringify(list).includes("/home/lm"), "the remote path stays on the server");
  });

  await test("bad machine entries are refused (name, relative path, missing fields, duplicates)", async () => {
    for (const entry of [{ machine: "local", path: "/x" }, { machine: "Box", path: "/x" }, { machine: "../x", path: "/x" },
      { machine: "box", path: "x" }, { machine: "box" }, { path: "/x" }, null, 7]) {
      assert.throws(() => projects(JSON.stringify({ P: entry })), JSON.stringify(entry));
    }
    assert.throws(() => projects(JSON.stringify({ A: { machine: "box", path: "/x" }, B: { machine: "box", path: "/x" } })));
  });

  const [remote, local] = projects(JSON.stringify({ "demo — Box": { machine: "box-1", path: "/home/lm/projects/demo" }, Alpha: "/fixtures/alpha" }));

  await test("the projects op tells the browser which machine a project is on, and nothing else about it", async () => {
    const res = await bridge(new Request("http://127.0.0.1:3410/api/factory", {
      method: "POST", body: JSON.stringify({ op: "projects" }),
      headers: { host: "127.0.0.1:3410", origin: "http://127.0.0.1:3410", "x-factory": "1", "content-type": "application/json" },
    }), (() => { throw new Error("no events"); }) as never, async () => { throw new Error("no host"); }, () => [remote, local], fetch, new Sessions());
    assert.deepEqual(await res.json(), [{ id: remote.id, name: "demo — Box", machine: "box-1" }, { id: local.id, name: "Alpha" }]);
  });

  await test("connection() asks the machine's link for the project's host by its remote workspace id", async () => {
    // Not connected: no link socket.
    await assert.rejects(connection(remote), (e: unknown) => e instanceof Failure && e.status === 503 && /isn't connected/.test(e.message));
    const run = join(home, ".loxomi", "machines", "run");
    mkdirSync(run, { recursive: true, mode: 0o700 });
    const asked: unknown[] = [];
    let answer: { status: number; body: unknown } = { status: 200, body: { base: "http://127.0.0.1:45123", token: "machine_host_fixture_token" } };
    const link = createServer((req, res) => {
      let data = "";
      req.on("data", (c) => { data += c; });
      req.on("end", () => {
        asked.push({ method: req.method, url: req.url, body: JSON.parse(data) });
        res.writeHead(answer.status, { "content-type": "application/json" }).end(JSON.stringify(answer.body));
      });
    });
    await new Promise<void>((ok) => link.listen(join(run, "box-1.sock"), ok));
    try {
      assert.deepEqual(await connection(remote), { base: "http://127.0.0.1:45123", token: "machine_host_fixture_token" });
      assert.deepEqual(asked, [{ method: "POST", url: "/host", body: { project: sha("/home/lm/projects/demo") } }]);
      answer = { status: 409, body: { error: { code: "not_connected", message: "Box is reconnecting." } } };
      await assert.rejects(connection(remote), (e: unknown) => e instanceof Failure && e.status === 503 && e.message === "Box is reconnecting.");
      answer = { status: 200, body: { base: "http://example.com:1", token: "t" } };
      await assert.rejects(connection(remote), "only a loopback host is accepted");
    } finally { await new Promise((ok) => link.close(ok)); }
  });

  const host = { base: "http://127.0.0.1:4391", token: "machine_mark_fixture_token" };
  const seen: { path: string; mark: string | null }[] = [];
  const transport = async (url: string, init: RequestInit) => {
    const target = new URL(url);
    seen.push({ path: target.pathname, mark: new Headers(init.headers).get("x-loxomi-remote") });
    if (target.pathname === "/sessions") return Response.json({ sessions: [] });
    if (target.pathname === "/agents") return Response.json([]);
    return Response.json({ error: "unexpected" }, { status: 500 });
  };
  const run = async (project: string, op: string, extra: Record<string, unknown> = {}) => (await bridge(new Request("http://127.0.0.1:3410/api/factory", {
    method: "POST", body: JSON.stringify({ op, project, ...extra }),
    headers: { host: "127.0.0.1:3410", origin: "http://127.0.0.1:3410", "x-factory": "1", "content-type": "application/json" },
  }), (() => { throw new Error("no events"); }) as never, async () => host, () => [remote, local], transport as never, new Sessions())).status;

  await test("every host request for a machine project is marked x-loxomi-remote: 1; a local project's isn't", async () => {
    seen.length = 0;
    assert.equal(await run(remote.id, "directory"), 200);
    assert.ok(seen.length > 0 && seen.every((s) => s.mark === "1"), JSON.stringify(seen));
    seen.length = 0;
    assert.equal(await run(local.id, "directory"), 200);
    assert.ok(seen.length > 0 && seen.every((s) => s.mark === null), JSON.stringify(seen));
  });

  await test("this-Mac-only ops (remote access, removing a usage sign-in) are refused for a machine project", async () => {
    assert.equal(await run(remote.id, "remote-connector"), 403);
    assert.equal(await run(remote.id, "usage-signin-remove", { factory: "software-factory", id: "acc_00000000000000d1", confirm: true }), 403);
  });
} catch (error) {
  console.error(error);
  process.exit(1);
} finally {
  rmSync(home, { recursive: true, force: true });
}

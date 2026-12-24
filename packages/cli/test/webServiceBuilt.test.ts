// webService for an LM installed from npm: the built app in <version>/web, run by Node.js, and what an
// update beside it sees. The same fixture as webService.test.ts: a fake server on a random loopback port.
import { expect } from "bun:test";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { BUILT_ENTRY, builtPlan } from "../src/webService";
import { workspaceId } from "../src/agentStore";
import { Lab, cleanupAfterEach, end, freePort, test, until } from "./fixtures/webLab";

cleanupAfterEach();

/** A lab whose project has no app of its own, with LM versions installed side by side. */
function installed(...ids: string[]) {
  const lab = new Lab();
  const project = join(lab.home, "shop"), versions = join(realpathSync(lab.home), "npm");
  mkdirSync(project);
  for (const id of ids) {
    mkdirSync(join(versions, id, "web"), { recursive: true });
    writeFileSync(join(versions, id, "web", BUILT_ENTRY), "");
  }
  const at = (id: string) => lab.service({}, { root: project, install: join(versions, id) });
  // The fake answers for one project id, the lab's; the service asks about its own.
  Object.assign(lab, { project: workspaceId(project) });
  return { lab, at, versions, record: join(lab.state, "web", workspaceId(versions) + ".json") };
}

test("an installed LM runs its built app with Node.js, as production, on the fixed address", async () => {
  const { lab, at, versions, record } = installed("v1");
  const web = at("v1");
  expect(await web.start()).toMatchObject({ ok: true, state: "managed-running", readiness: { http: 200, factories: 200 } });
  const plan = lab.spawns[0]!;
  expect(plan.argv).toEqual([Bun.which("node", { PATH: plan.env.PATH! })!, join(versions, "v1", "web", BUILT_ENTRY)]);
  expect(plan).toMatchObject({ cwd: join(versions, "v1", "web"), detached: true, env: {
    NODE_ENV: "production", HOSTNAME: "127.0.0.1", PORT: String(lab.port), FACTORY_PORT: String(lab.port), LM_PROJECTS_FILE: web.projectsPath } });
  expect(JSON.parse(readFileSync(record, "utf8"))).toMatchObject({ port: lab.port, cwd: join(versions, "v1", "web"), state: "running" });
  expect(await web.stop()).toMatchObject({ ok: true, state: "stopped" });
});

test("the built app reads hosts under the home of LM's own state", () => {
  const env = builtPlan("/v/web", "/bin/node", 3410, { HOME: "/Users/me" }, "/else/.loxomi").env;
  expect(env.HOME).toBe("/else");
  expect(builtPlan("/v/web", "/bin/node", 3410, { HOME: "/Users/me" }, "/tmp/state").env.HOME).toBe("/Users/me");
});

test("after an update the new version knows the old one's web app, leaves it running on start, and replaces it on restart", async () => {
  const { lab, at, versions } = installed("v1", "v2");
  const old = await at("v1").start();
  expect(at("v2").reconcile()).toMatchObject({ state: "managed" });
  const again = await at("v2").start();
  expect(again).toMatchObject({ ok: true, state: "managed-running", changed: false, pid: old.pid });
  expect(again.detail).toContain("another installed version of LM");
  expect((await at("v1").start()).detail).not.toContain("another installed version");
  expect(lab.spawns).toHaveLength(1);
  const moved = await at("v2").restart();
  expect(moved).toMatchObject({ ok: true, state: "managed-running", changed: true });
  expect(lab.spawns[1]!.cwd).toBe(join(versions, "v2", "web"));
  expect(lab.signals).toEqual([{ pgid: old.pid!, signal: "SIGINT" }]);
  // The old version's host, still running, stops the new one as its own too.
  expect(await at("v1").stop()).toMatchObject({ ok: true, state: "stopped" });
});

test("a web app of another folder is still foreign: only versions beside this one are LM's", async () => {
  const { lab, at } = installed("v1");
  const elsewhere = join(realpathSync(lab.home), "other", "v1", "web");
  mkdirSync(elsewhere, { recursive: true });
  const fake = lab.launch(elsewhere);
  expect(await until(async () => (await lab.page()) === 200)).toBe(true);
  expect(await at("v1").start()).toMatchObject({ ok: false, state: "foreign-listener", code: "port_in_use" });
  expect(await at("v1").restart()).toMatchObject({ ok: false, state: "foreign-listener" });
  expect(lab.signals).toEqual([]);
  await end(fake);
});

test("a host starting up keeps a record for another port", async () => {
  const { lab, at, versions } = installed("v1");
  const started = await at("v1").start();
  const host = lab.service({}, { root: join(lab.home, "shop"), install: join(versions, "v1"), port: freePort() });
  expect(host.reconcile()).toMatchObject({ state: "unknown" });
  expect(await at("v1").status()).toMatchObject({ ok: true, state: "managed-running", pid: started.pid });
  expect(await at("v1").stop()).toMatchObject({ ok: true, state: "stopped" });
  expect(dirname(versions)).toBe(realpathSync(lab.home));
});

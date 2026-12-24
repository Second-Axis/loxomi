// #595 producer fixtures for the Queue board (frontend-lead, #435). Every
// value comes from the real taskQueueApi handler over a real TaskQueue, at
// fixed times, so the file is exactly what the routes return. Regenerate
// with UPDATE_FIXTURES=1 after an intended contract change.
import { afterEach, expect, setSystemTime, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FactoryRuntime, loadFactory, type Principal } from "@secondaxis/core";
import { taskQueueApi, type TaskHost } from "../src/taskQueueApi";

const template = join(import.meta.dir, "../../core/test/fixtures/lead-team");
const fixture = join(import.meta.dir, "../../core/test/fixtures/task-queue-feed.json");
const owner: Principal = { kind: "user", id: "aakash", name: "Aakash" };
const member: Principal = { kind: "user", id: "kabir@example.com", name: "Kabir" };
const BASE = Date.parse("2026-12-13T09:00:00.000Z");
const dirs: string[] = [];
afterEach(() => {
  setSystemTime();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function routes(runtime: FactoryRuntime) {
  const host: TaskHost = {
    factory: runtime.definition.id,
    owner: owner.id,
    queue: runtime.queue, board: runtime.board,
    names: () => ({}),
    workers: () => [...runtime.definition.agents.values()].map((a) => ({ id: a.id, name: a.name, running: false, paused: false, queuedJobs: 0 })),
    active: () => false,
    // As roles.ts names them.
    askedBy: (task, reader) => ((who) => who === null || who === reader ? undefined : who === owner.id ? "the owner" : runtime.nameOfPerson(who))(runtime.queue.personOf(task)),
    message: (task, viewer) => runtime.ownerMessage(task, owner.id, viewer),
    replyTo: (task) => runtime.replyTo(task),
    person: (id) => runtime.nameOfPerson(id),
    memberCapacity: () => true,
    inboxRoom: () => true,
    deliver() {},
    wake() {},
    answered() {},
    decide: () => {},
    unattributed: () => ({ tasks: 0, jobs: 0, monitors: 0 }),
  };
  const api = taskQueueApi(host, (p) => (p.kind === "user" && p.id === owner.id ? "owner" : p.kind === "user" && p.id === member.id ? "user" : null));
  return async (who: Principal, method: string, path: string, body?: object) => {
    const res = await api(new Request("http://host" + "/factories/" + host.factory + path,
      { method, ...(body ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}) }), who,
      "/factories/" + host.factory + path.replace(/\?.*$/, ""));
    expect(res.status).toBeLessThan(300);
    return res.json() as Promise<any>;
  };
}
/** Each step one second later, so every timestamp in the file is fixed. */
function clock() {
  let t = BASE;
  return () => setSystemTime(new Date((t += 1000)));
}

async function produce() {
  const out: Record<string, unknown> = {};
  // 1. One open root with two children, plus one unrelated open task (owner view).
  {
    const r = new FactoryRuntime(loadFactory(template), ":memory:");
    const tick = clock();
    const http = routes(r);
    tick();
    const root = (await http(owner, "POST", "/tasks", { request: "Ship the billing export\nCustomers download a CSV of invoices.", title: "Billing export ships", assignee: "orchestrator", requestKey: "f1" })).task.id;
    tick();
    await http(owner, "POST", "/tasks", { request: "Build the CSV endpoint", assignee: "backend-lead", parent: root, requestKey: "f2" });
    tick();
    await http(owner, "POST", "/tasks", { request: "Add the download button", assignee: "frontend-lead", parent: root, requestKey: "f3" });
    tick();
    await http(owner, "POST", "/tasks", { request: "Rotate the staging certificates", assignee: "ci-management", urgency: "low", requestKey: "f4" });
    out.tree = await http(owner, "GET", "/tasks?scope=open");
    r.close();
  }
  // 2. 60 closed plus 3 open: the open list and the first closed page.
  {
    const r = new FactoryRuntime(loadFactory(template), ":memory:");
    const tick = clock();
    for (let i = 0; i < 60; i++) {
      tick();
      const t = r.queue.create(owner, { text: "Closed task " + (i + 1), assignee: "backend-lead", source: "api" }).task.id;
      r.queue.update({ kind: "agent", id: "backend-lead" }, t, i % 4 === 0 ? { status: "cancelled" } : { status: "done", result: "Done " + (i + 1) + "." });
    }
    for (let i = 0; i < 3; i++) {
      tick();
      r.queue.create(owner, { text: "Open task " + (i + 1), assignee: "frontend-lead", source: "api" });
    }
    const http = routes(r);
    out.history = { open: await http(owner, "GET", "/tasks?scope=open"), closedFirstPage: await http(owner, "GET", "/tasks?scope=closed") };
    r.close();
  }
  // 3. A legacy row whose 2,000-character request had no stored title source; and
  //    an explicit-title task that was retitled, and a blocked task with its blocker.
  {
    const dir = mkdtempSync(join(tmpdir(), "feed-fixture-"));
    dirs.push(dir);
    const file = join(dir, "factory.db");
    let r = new FactoryRuntime(loadFactory(template), file);
    const tick = clock();
    tick();
    const request = "Investigate why nightly exports time out for the largest workspaces " + "and collect timings per stage ".repeat(64) + "\nSecond line with details.";
    const legacy = r.queue.create(owner, { text: request, assignee: "backend-lead", source: "api" }).task.id;
    r.close();
    const db = new Database(file);
    db.run("UPDATE tasks SET title_source=NULL, title=? WHERE id=?", [request.trim().split("\n")[0]!.slice(0, 79) + "…", legacy]);
    db.close();
    r = new FactoryRuntime(loadFactory(template), file);
    const http = routes(r);
    tick();
    const named = (await http(owner, "POST", "/tasks", { request: "The board header wraps on small screens. Fix it.", title: "Header fits on phones", assignee: "frontend-lead", requestKey: "t1" })).task.id;
    tick();
    await http(owner, "PATCH", "/tasks/" + named, { revision: 1, title: "Board header fits at 360px" });
    tick();
    const blocked = (await http(owner, "POST", "/tasks", { request: "Rotate the production signing key", assignee: "ci-management", requestKey: "t2" })).task.id;
    tick();
    r.queue.update({ kind: "agent", id: "ci-management" }, blocked, { status: "blocked", note: "Waiting on the owner's decision about production credentials. The old key expires Friday." });
    const legacyDetail = await http(owner, "GET", "/tasks/" + legacy);
    out.legacyTitle = { task: legacyDetail.task, requestLength: legacyDetail.request.text.length };
    out.explicitTitle = await http(owner, "GET", "/tasks/" + named);
    out.blocked = (await http(owner, "GET", "/tasks/" + blocked)).task;
    r.close();
  }
  // 4. A member's view: the whole Queue with every link, and caps on what they asked for only.
  {
    const r = new FactoryRuntime(loadFactory(template), ":memory:");
    const tick = clock();
    const http = routes(r);
    tick();
    const plan = (await http(owner, "POST", "/tasks", { request: "Owner-only planning", assignee: "orchestrator", requestKey: "m0" })).task.id;
    tick();
    const mine = (await http(member, "POST", "/tasks", { request: "Kabir: export my team's invoices", assignee: "backend-lead", requestKey: "m1" })).task.id;
    tick();
    const other = (await http(member, "POST", "/tasks", { request: "Kabir: fix the invoice date format", assignee: "frontend-lead", requestKey: "m2" })).task.id;
    tick();
    await http(owner, "PATCH", "/tasks/" + mine, { revision: 1, parent: plan, related: [other] });
    out.memberView = { list: await http(member, "GET", "/tasks?scope=open"), detail: await http(member, "GET", "/tasks/" + mine),
      ownerSees: (await http(owner, "GET", "/tasks/" + mine)).task };
    r.close();
  }
  return out;
}

test("#595 feed fixtures for the Queue board are exactly what the routes produce", async () => {
  const produced = JSON.stringify(await produce(), null, 2) + "\n";
  if (process.env.UPDATE_FIXTURES === "1" || !existsSync(fixture)) writeFileSync(fixture, produced);
  expect(readFileSync(fixture, "utf8")).toBe(produced);
  const f = JSON.parse(produced);
  // The cases the board needs, as stated on #435.
  expect(f.tree.tasks.map((t: any) => [t.title, t.parent === null, t.children.length])).toEqual(expect.arrayContaining([
    ["Billing export ships", true, 2], ["Rotate the staging certificates", true, 0]]));
  expect([f.history.open.tasks.length, f.history.closedFirstPage.tasks.length, typeof f.history.closedFirstPage.next]).toEqual([3, 50, "string"]);
  expect([f.legacyTitle.requestLength > 2000, f.legacyTitle.task.title.length <= 120, f.legacyTitle.task.titleSource]).toEqual([true, true, "derived"]);
  expect([f.explicitTitle.task.title, f.explicitTitle.task.titleSource]).toEqual(["Board header fits at 360px", "explicit"]);
  expect(f.explicitTitle.activity.filter((a: any) => a.kind === "retitled").map((a: any) => [a.from, a.to])).toEqual([["Header fits on phones", "Board header fits at 360px"]]);
  expect(f.blocked.blocker).toBe("Waiting on the owner's decision about production credentials.");
  expect(f.memberView.detail.task.parent).toBe(f.memberView.ownerSees.parent);
  expect(f.memberView.list.tasks.map((t: any) => [t.title, t.caps.canCancel, t.caps.canComment])).toEqual(expect.arrayContaining([
    ["Owner-only planning", false, false], ["Kabir: export my team's invoices", true, true]]));
});

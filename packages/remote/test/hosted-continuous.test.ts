// Post-sign-in proof on the BUILT hosted bundle (#1886 r21, a release gate with hosting's scan):
// one continuous page life per case, in a fresh bun process (hosted-boot-run.ts): GIS sign-in
// callback with no kept token → session → the app for that mode → 20 s of real polls and live
// NDJSON frames. Requires 0 errors (React #185 included), each event rendered exactly once, one
// events stream, the mode's own ops only, and bounded render activity (no update loop).
// Run once with this harness's DOM and once with hosting's stub style (hostile: new matchMedia
// object per call, Proxy getComputedStyle, rAF as setTimeout 0, observers that never fire).
// UI root as in hosted-boot.test.ts; skipped without real node_modules.
import { beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { scratch } from "./tmp";

const root = join(import.meta.dir, "..", "..", "..");
const uiFile = join(import.meta.dir, "..", ".test-ui-root");
const UI = existsSync(uiFile) ? readFileSync(uiFile, "utf8").trim() : join(root, "apps/factory-ui");
const modules = join(UI, "node_modules");
const REAL = existsSync(modules) && !lstatSync(modules).isSymbolicLink() && existsSync(join(modules, "@happy-dom/global-registrator"));
if (!REAL) console.log("SKIP hosted continuous: " + modules + " is missing, symlinked or has no happy-dom");

const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
const tok = (tag: string) => b64({ alg: "none" }) + "." + b64({ exp: Math.floor(Date.now() / 1000) + 3600, sub: "fixture-" + tag }) + ".fixture";
const OWNER = { status: 200, body: { mode: "owner" } };
const MEMBER = { status: 200, body: { mode: "member", principal: "user:member@example.test", project: "ws1" } };
const PENDING = { status: 403, body: { code: "owner_binding_pending", error: "Approve this sign-in on your Mac: Settings → Remote access." } };
const OWNER_OPS = /^(directory|detail|events|send|stop|steer|tasks|task|approvals|monitors)@/;
const MEMBER_OPS = /^(factories|team|capacity|tasks|task)@/;

let dir = "", app = "";
beforeAll(() => {
  if (!REAL) return;
  dir = scratch("cont-");
  const p = Bun.spawnSync([process.execPath, join(root, "packages/remote/scripts/bundle-hosted.ts"), UI, join(dir, "out")], { cwd: root });
  if (p.exitCode !== 0) throw new Error("hosted build failed: " + p.stderr.toString());
  app = join(dir, "out", "app.js");
});
type Run = { text: string; ops: string[]; rows: Record<string, number>; perSecond: number[]; errors: string[]; token: string | null; gis: string[];
  stubbed: { computedProxy: boolean; hidden: boolean } };
let n = 0;
function life(scenario: Record<string, unknown>): Run {
  const sc = join(dir, "sc-" + ++n + ".json"), store = join(dir, "tab-" + n + ".json");
  writeFileSync(sc, JSON.stringify(scenario));
  writeFileSync(store, "{}");
  const p = Bun.spawnSync([process.execPath, join(import.meta.dir, "hosted-boot-run.ts"), UI, app, store, sc], { cwd: root });
  const line = p.stdout.toString().trim().split("\n").pop()!;
  if (p.exitCode !== 0 || !line?.startsWith("{")) throw new Error("page life failed: " + p.stderr.toString().slice(0, 2000));
  return JSON.parse(line);
}
const count = (r: Run, op: string) => r.ops.filter(o => o.startsWith(op + "@")).length;
// No update loop: after the first paint, DOM activity stays small and doesn't grow.
function bounded(r: Run) {
  const later = r.perSecond.slice(2);
  expect(Math.max(0, ...later)).toBeLessThan(60);
  const half = Math.floor(later.length / 2);
  const sum = (a: number[]) => a.reduce((x, y) => x + y, 0);
  expect(sum(later.slice(half))).toBeLessThanOrEqual(sum(later.slice(0, half)) + 40);
}

setDefaultTimeout(60_000);
for (const hostile of [false, true]) describe.skipIf(!REAL)("post-sign-in, built app.js" + (hostile ? ", hosting's stub style" : ""), () => {
  test("owner: sign-in → Page → the chat's history, 20 s of polls and 5 live frames; every row once, 0 errors", () => {
    const r = life({ signIn: tok("owner"), session: [OWNER], chat: { history: 4, live: 5, liveEveryMs: 2000 }, watchMs: 20_000, hostile });
    expect(r.stubbed).toEqual({ computedProxy: hostile, hidden: false });
    expect(r.errors).toEqual([]);
    expect(r.gis).toContain("initialize");
    expect(r.token).not.toBeNull();
    expect(Object.keys(r.rows).length).toBe(9);
    for (const [text, times] of Object.entries(r.rows)) expect([text, times]).toEqual([text, 1]);
    expect(count(r, "events")).toBe(1);
    expect(count(r, "directory")).toBeGreaterThanOrEqual(3);
    expect(count(r, "detail")).toBeGreaterThanOrEqual(3);
    // The owner's page, never the member home: that one reads the team. The sidebar's Queue count
    // (task 391) looks the Factories up every 10 s until it finds one; this fixture has none.
    expect(r.ops.some(o => /^(team|capacity)@/.test(o))).toBe(false);
    expect(count(r, "factories")).toBeGreaterThanOrEqual(1);
    expect(count(r, "factories")).toBeLessThanOrEqual(3);
    expect(r.ops.every(o => o.endsWith(":bearer"))).toBe(true);
    bounded(r);
  });
  test("owner: the message board's entry shows once the relay answers for it, and the page asks for it once", () => {
    const r = life({ signIn: tok("board"), session: [OWNER], chat: { history: 1, live: 0, liveEveryMs: 1000 }, watchMs: 3_000, hostile, ops: {
      factories: { status: 200, body: { status: "ok", factories: [{ id: "f1", role: "owner" }] } },
      "message-board": { status: 200, body: { status: "ok", posts: [], topics: [], next: null } } } });
    expect(r.errors).toEqual([]);
    expect(r.text).toContain("Message board");
    expect(count(r, "message-board")).toBe(1);
  });
  test("teammate: sign-in → the app and the chat, 20 s of polls and 5 live frames; every row once, no owner op, 0 errors", () => {
    const r = life({ signIn: tok("teammate"), session: [MEMBER], chat: { history: 4, live: 5, liveEveryMs: 2000 }, watchMs: 20_000, hostile });
    expect(r.errors).toEqual([]);
    expect(Object.keys(r.rows).length).toBe(9);
    for (const [text, times] of Object.entries(r.rows)) expect([text, times]).toEqual([text, 1]);
    expect(count(r, "events")).toBe(1);
    expect(count(r, "directory")).toBeGreaterThanOrEqual(3);
    expect(count(r, "detail")).toBeGreaterThanOrEqual(3);
    const chat = /^(session|directory|detail|events|queued)@/; // queued: their own waiting messages
    expect(r.ops.filter(o => o.includes("@") && !chat.test(o) && !MEMBER_OPS.test(o))).toEqual([]);
    bounded(r);
  });
  // An LM from before teammates' chats refuses the directory op; the page then shows Settings and the Queue only.
  test("member on an older LM: sign-in → MemberHome, polling only member ops; 0 errors", () => {
    const r = life({ signIn: tok("member"), session: [MEMBER], watchMs: 20_000, hostile,
      ops: { directory: { status: 403, body: { error: "That action isn't available remotely." } }, factories: { status: 200, body: { factories: [{ id: "f1", name: "Fixture factory", role: "member" }] } } } });
    expect(r.errors).toEqual([]);
    const relayed = r.ops.filter(o => o.includes("@"));
    expect(relayed.filter(o => !/^session@/.test(o)).length).toBeGreaterThanOrEqual(3);
    // The one directory is the question itself, asked once after sign-in.
    expect(relayed.filter(o => OWNER_OPS.test(o) && !MEMBER_OPS.test(o))).toEqual(["directory@ws1:bearer"]);
    expect(r.text).toContain("Signed in as owner@example.test");
    bounded(r);
  });
  test("pending → owner: the 5 s re-check flips to the real app, then 3 live frames; every row once, 0 errors", () => {
    const r = life({ signIn: tok("pending"), session: [PENDING, OWNER], chat: { history: 2, live: 3, liveEveryMs: 1500 }, watchMs: 15_000, hostile });
    expect(r.errors).toEqual([]);
    expect(r.ops.filter(o => o.startsWith("session@")).length).toBeGreaterThanOrEqual(3);
    for (const [text, times] of Object.entries(r.rows)) expect([text, times]).toEqual([text, 1]);
    expect(Object.keys(r.rows).length).toBe(5);
    expect(count(r, "events")).toBe(1);
    bounded(r);
  });
});

// Hosting's DEFAULT stub reports document.hidden as a truthy Proxy forever. usePoll's hidden-tab pause
// (#1886 item 3) then parks every poll after its first read, by design, and live frames still arrive
// on the one events stream. So that mode can't show poll counts; it still has to show 0 errors.
describe.skipIf(!REAL)("post-sign-in, built app.js, hosting's default stub (tab always hidden)", () => {
  test("owner: Page and the chat render, each poll reads once and parks, 5 live frames still render once; 0 errors", () => {
    const r = life({ signIn: tok("hidden"), session: [OWNER], chat: { history: 4, live: 5, liveEveryMs: 1500 }, watchMs: 12_000, hostile: "hidden" });
    expect(r.stubbed).toEqual({ computedProxy: true, hidden: true });
    expect(r.errors).toEqual([]);
    expect(Object.keys(r.rows).length).toBe(9);
    for (const [text, times] of Object.entries(r.rows)) expect([text, times]).toEqual([text, 1]);
    expect(count(r, "events")).toBe(1);
    expect(count(r, "directory")).toBe(1);
    expect(count(r, "detail")).toBeLessThanOrEqual(2);
    bounded(r);
  });
});

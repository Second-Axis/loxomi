// #1886 r7: members keep the existing member path (relay → connector → host routes, host JSON), and the
// new hosted bundle must still work against the OLD relay and connector during the swap. A member's
// Settings and Queue render from host-JSON fixtures through hosted/client.ts's adapter. The BUILT
// app.js in a fresh bun process (hosted-boot-run.ts); fake GIS and relay; synthetic fixtures (the
// Queue's is the producer fixture pinned in apps/factory-ui/tests/fixtures/task-queue-feed.json).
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
if (!REAL) console.log("SKIP hosted member: " + modules + " is missing, symlinked or has no happy-dom");

const KEY = "loxomi.remote.idToken";
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
const tok = (tag: string) => b64({ alg: "none" }) + "." + b64({ exp: Math.floor(Date.now() / 1000) + 3600, sub: "fixture-" + tag }) + ".fixture";
const MEMBER = { status: 200, body: { mode: "member", principal: "user:member@example.test", project: "ws1" } };
const OLD_RELAY = { status: 403, body: { error: "That action isn't available remotely." } };

// Host JSON, as the host's member routes answer (not the UI's decoded shapes).
const feed = JSON.parse(readFileSync(join(UI, "tests/fixtures/task-queue-feed.json"), "utf8"));
const HOST = {
  // An LM from before teammates' chats (task 317): its connector refuses the op, so the page keeps this view.
  directory: { status: 403, body: { error: "That action isn't available remotely." } },
  factories: { status: 200, body: { factories: [{ id: "fixture-factory", role: "user" }] } },
  team: { status: 200, body: {
    factory: "fixture-factory", viewer: { principal: "user:member@example.test", role: "user" },
    settings: { capacity: "team", revision: 3 },
    members: [{ principal: "user:owner", role: "owner", status: "active" }, { principal: "user:member@example.test", role: "user", status: "active" }],
    subscriptions: [], credentials: [], models: [], accounts: [], canAdd: {},
    agents: [{ name: "planner", description: "Plans" }],
  } },
  tasks: { status: 200, body: feed.memberView.list },
};
const TITLES = (feed.memberView.list.tasks as { title: string }[]).map(t => t.title);

let dir = "", app = "";
beforeAll(() => {
  if (!REAL) return;
  dir = scratch("member-");
  const p = Bun.spawnSync([process.execPath, join(root, "packages/remote/scripts/bundle-hosted.ts"), UI, join(dir, "out")], { cwd: root });
  if (p.exitCode !== 0) throw new Error("hosted build failed: " + p.stderr.toString());
  app = join(dir, "out", "app.js");
});
type Run = { text: string; steps: string[]; ops: string[]; errors: string[] };
let n = 0;
function load(scenario: Record<string, unknown>): Run {
  const store = join(dir, "tab-" + ++n + ".json"), sc = join(dir, "sc-" + n + ".json");
  writeFileSync(store, JSON.stringify({ [KEY]: tok("member-" + n) }));
  writeFileSync(sc, JSON.stringify({ ops: HOST, waitMs: 1500, click: ["Teammates", "Queue"], ...scenario }));
  const p = Bun.spawnSync([process.execPath, join(import.meta.dir, "hosted-boot-run.ts"), UI, app, store, sc], { cwd: root });
  const line = p.stdout.toString().trim().split("\n").pop()!;
  if (p.exitCode !== 0 || !line?.startsWith("{")) throw new Error("page load failed: " + p.stderr.toString().slice(0, 2000));
  return JSON.parse(line);
}

setDefaultTimeout(30_000);
describe.skipIf(!REAL)("member Settings and Queue from host JSON, through the hosted adapter (built app.js)", () => {
  for (const [name, session] of [["new relay (session: member)", MEMBER], ["old relay (session op refused)", OLD_RELAY]] as const) {
    test(name + ": Settings shows the Factory's team, then Queue lists the member's tasks; 0 errors", () => {
      const r = load({ session: [session] });
      expect(r.errors).toEqual([]);
      const [settings, teammates, queue] = r.steps;
      expect(settings).toMatch(/Accounts\s*Models\s*MCP servers\s*Connections\s*Teammates/);
      expect(settings).not.toMatch(/Settings couldn't be loaded|unexpected result|Team settings aren't available/);
      // Teammates: the capacity line exists only once lib/settings has decoded the host's nested
      // settings.capacity (raw host JSON has no top-level capacity).
      expect(teammates).toContain("Team · team jobs run on the requester's own connected accounts, then on accounts shared with the team. Only the owner can change this.");
      expect(r.ops).toContain("factories@ws1:bearer");
      expect(r.ops.some(o => o.startsWith("team@ws1:bearer"))).toBe(true);
      // Queue: the host's member board JSON decoded by lib/tasks.
      for (const title of TITLES) expect(queue).toContain(title);
      expect(queue).not.toMatch(/The host returned an unexpected/);
      expect(r.ops.some(o => o.startsWith("tasks@ws1:bearer"))).toBe(true);
      // Members never send owner ops, whichever relay answers.
      expect(r.ops.filter(o => /^(detail|events|send|approvals|monitors)@/.test(o))).toEqual([]);
    });
  }
});

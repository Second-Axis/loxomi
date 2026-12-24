// #1886 r20/r36: the hosted OWNER signs out through the actual control, the "This browser" row at the
// top of Settings, and a revoke mid-stream gets the same cleanup. The BUILT app.js, one fresh bun
// process per page load (hosted-boot-run.ts), one persisted tab storage; fake GIS and relay; a live
// fixture chat; synthetic tokens. Each run is watched for 20 s after the click with real timers.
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
if (!REAL) console.log("SKIP hosted sign-out: " + modules + " is missing, symlinked or has no happy-dom");

const KEY = "loxomi.remote.idToken";
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
const tok = (tag: string) => b64({ alg: "none" }) + "." + b64({ exp: Math.floor(Date.now() / 1000) + 3600, sub: "fixture-" + tag }) + ".fixture";
const OWNER = { status: 200, body: { mode: "owner" } };
const CHAT = { history: 2, live: 20, liveEveryMs: 1000, extra: ["s_fixture2"] };
// Settings loaded: one Factory and a minimal team answer, as the connector's bridge returns them.
const SETTINGS_OK = {
  factories: { status: 200, body: { status: "ok", factories: [{ id: "fixture-factory", role: "owner" }] } },
  team: { status: 200, body: { status: "ok", factory: "fixture-factory", viewer: { principal: "user:owner", role: "owner" },
    capacity: "team", revision: 1, members: [{ principal: "user:owner", role: "owner", status: "active" }],
    credentials: [], subscriptions: [], models: [], agents: [], accounts: [], canAdd: {} } },
};
const ROW = "Signed in as owner@example.test on this browser.";

let dir = "", app = "";
beforeAll(() => {
  if (!REAL) return;
  dir = scratch("signout-");
  const p = Bun.spawnSync([process.execPath, join(root, "packages/remote/scripts/bundle-hosted.ts"), UI, join(dir, "out")], { cwd: root });
  if (p.exitCode !== 0) throw new Error("hosted build failed: " + p.stderr.toString());
  app = join(dir, "out", "app.js");
});
type Run = { text: string; steps: string[]; gis: string[]; ops: string[]; opsAfter: string[]; opsAfterRevoke: string[] | null; cancelled: number; openStreams: number;
  opened: string[]; headings: string[]; keys: string[]; token: string | null; errors: string[] };
let n = 0;
function load(store: string, scenario: Record<string, unknown>): Run {
  const sc = join(dir, "sc-" + ++n + ".json");
  writeFileSync(sc, JSON.stringify(scenario));
  const p = Bun.spawnSync([process.execPath, join(import.meta.dir, "hosted-boot-run.ts"), UI, app, store, sc], { cwd: root });
  const line = p.stdout.toString().trim().split("\n").pop()!;
  if (p.exitCode !== 0 || !line?.startsWith("{")) throw new Error("page load failed: " + p.stderr.toString().slice(0, 2000));
  return JSON.parse(line);
}
const tab = () => { const f = join(dir, "tab-" + ++n + ".json"); writeFileSync(f, "{}"); return f; };
const remembered = (r: Run) => r.keys.filter(k => k.startsWith("loxomi.remember."));

// Signed in with Google in this tab, the owner opens the second chat (saved for a reload), watches it
// stream, opens Settings and presses Sign out; then 20 s with nothing more from the page.
function signOutRun(ops: Record<string, unknown>) {
  const store = tab();
  const r = load(store, { signIn: tok("signout"), session: [OWNER], chat: CHAT, ops, waitMs: 1200, watchMs: 2500,
    click: ["Session fixture2", "Settings", "Sign out"], afterMs: 20_000 });
  return { store, r };
}
function signedOut(store: string, r: Run, settingsText: RegExp) {
  expect(r.errors).toEqual([]);
  expect(r.opened).toContain("s_fixture2");
  // The row heads Settings (steps: before, after each click).
  const settings = r.steps[2]!;
  expect(settings).toContain(ROW);
  expect(settings).toMatch(settingsText);
  expect(settings.indexOf(ROW)).toBeLessThan(settings.search(settingsText));
  // Before Sign out the app was live: the chat streamed (Page ends its stream when Settings replaces the
  // chat) and the directory kept polling under Settings. After it: the sign-in screen, no stream open,
  // and not one relay call for 20 s (four or more poll intervals).
  const before = r.ops.slice(0, r.ops.length - r.opsAfter.length);
  expect(before.filter(o => o.startsWith("directory@ws1:bearer")).length).toBeGreaterThanOrEqual(2);
  expect(r.cancelled).toBeGreaterThanOrEqual(1);
  expect(r.text).toContain("Sign in with your example.test account");
  expect(r.openStreams).toBe(0);
  expect(r.opsAfter).toEqual([]);
  expect(r.gis).toContain("disableAutoSelect");
  expect(r.token).toBeNull();
  expect(r.keys).toEqual([]);   // no token, no saved workspace or chat: this tab's storage is empty
  expect(JSON.parse(readFileSync(store, "utf8"))).toEqual({});
  // A reload in a fresh process: the sign-in screen, no GIS prompt, nothing relayed, no automatic re-entry.
  const again = load(store, { session: [OWNER], chat: CHAT, waitMs: 1500 });
  expect(again.errors).toEqual([]);
  expect(again.text).toContain("Sign in with your example.test account");
  expect(again.gis).toContain("initialize");
  expect(again.gis).not.toContain("prompt");
  expect(again.ops).toEqual([]);
}

setDefaultTimeout(90_000);
describe.skipIf(!REAL)("hosted owner sign-out, through the This browser row in Settings (built app.js)", () => {
  test("Settings loaded: the row heads Settings; after Sign out no stream is open, nothing is relayed for 20 s, the tab is empty, and a reload stays signed out", () => {
    const { store, r } = signOutRun(SETTINGS_OK);
    signedOut(store, r, /Accounts\s*Models\s*Agents\s*Connections\s*Teammates/);
  });
  test("Settings Blocked (team fails while the Mac is unreachable): the row still renders and Sign out still works", () => {
    const { store, r } = signOutRun({ factories: SETTINGS_OK.factories, team: { status: 503, body: { error: "Can't reach your Mac right now." } } });
    signedOut(store, r, /Settings couldn't be loaded/);
  });
  test("revoked mid-stream: back to the gate, the saved chat forgotten, the token kept, no relay retry; a later owner load opens the default chat", () => {
    const store = tab();
    // The second chat is open and saved; at 4 s the connector ends the stream with owner_revoked and
    // session now answers that this browser isn't bound (the request page).
    const r = load(store, { signIn: tok("revoked"), chat: { ...CHAT, revokeAtMs: 4000 }, waitMs: 1200, watchMs: 1000,
      session: [OWNER, OWNER, { status: 200, body: { mode: "signed-out", reason: "enrollment_required", owner: "none" } }],
      click: ["Session fixture2"], afterMs: 20_000 });
    expect(r.errors).toEqual([]);
    expect(r.opened).toEqual(["s_fixture1", "s_fixture2"]);
    expect(r.text).toContain("Request owner access to Fixture workspace");
    expect(r.headings[r.headings.length - 1]).not.toBe("Session fixture2");
    expect(remembered(r)).toEqual([]);
    expect(r.token).not.toBeNull();
    // From the revoke line on, for 20 s: the entry's one re-check (who am I, then session) and nothing
    // for the old chat, so no relay retry loop.
    expect(r.opsAfterRevoke).toEqual(["GET /v1/session:bearer", "session@ws1:bearer"]);
    // Access back: the owner app opens on the default chat, not the one saved before the revoke.
    const back = load(store, { session: [OWNER], chat: CHAT, waitMs: 1500 });
    expect(back.errors).toEqual([]);
    expect(back.opened).toEqual(["s_fixture1"]);
    expect(back.headings).not.toContain("Session fixture2");
  });
});

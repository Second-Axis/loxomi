// Reload receipt for the hosted app (#1886, Aakash #1890: "when i refresh it keeps getting logged out").
// Builds the real hosted bundle (the full app) from a UI root with REAL node_modules, then loads the
// built app.js once per "page load" in a FRESH bun process (hosted-boot-run.ts), so module memory is
// gone every time, against one persisted sessionStorage file. Fake GIS and a fake relay; synthetic
// tokens; nothing leaves the process.
// UI root: packages/remote/.test-ui-root when present, else this checkout's apps/factory-ui. Skipped
// (and says so) when that root has no real node_modules: never build against a symlinked one.
import { beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, lstatSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { scratch } from "./tmp";

const root = join(import.meta.dir, "..", "..", "..");
const uiFile = join(import.meta.dir, "..", ".test-ui-root");
const UI = existsSync(uiFile) ? readFileSync(uiFile, "utf8").trim() : join(root, "apps/factory-ui");
const modules = join(UI, "node_modules");
const REAL = existsSync(modules) && !lstatSync(modules).isSymbolicLink() && existsSync(join(modules, "@happy-dom/global-registrator"));
if (!REAL) console.log("SKIP hosted boot: " + modules + " is missing, symlinked or has no happy-dom");

const KEY = "loxomi.remote.idToken";
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
/** A synthetic Google-shaped token. Only its exp is read by the page; the connector verifies the rest. */
const tok = (secondsFromNow: number, tag: string) => b64({ alg: "none" }) + "." + b64({ exp: Math.floor(Date.now() / 1000) + secondsFromNow, sub: "fixture-" + tag }) + ".fixture";
const OWNER = { status: 200, body: { mode: "owner" } };
const NOT_REMOTE = { status: 403, body: { error: "That action isn't available remotely." } };
// What a teammate's chat ops answer (lib/bridge.ts memberChat), for an account that hasn't connected a subscription.
const TEAMMATE = {
  directory: { status: 200, body: { sessions: [{ sessionId: "s_lead", role: "driver", running: false, events: 1, members: 1, streams: 0 }],
    workers: [{ name: "orchestrator", agentId: "s_lead", description: "Runs the Factory", running: false, paused: false }] } },
  detail: { status: 200, body: { role: "driver", streams: [{ streamId: "main", running: false, queued: 0, task: null }], questions: [], approvals: [], choice: null,
    you: "user:member@example.test", present: [], turns: { ok: false, code: "no_account", message: "Connect an account in Settings › Accounts to get agent replies. Your messages are still posted." } } },
  events: { status: 200, body: { type: "live" } }, queued: { status: 200, body: { inputs: [] } },
  factories: { status: 200, body: { factories: [] } },
};
const MEMBER = { status: 200, body: { mode: "member", principal: "user:member@example.test", project: "ws1" } };

let dir = "", app = "";
beforeAll(() => {
  if (!REAL) return;
  dir = scratch("boot-");
  const p = Bun.spawnSync([process.execPath, join(root, "packages/remote/scripts/bundle-hosted.ts"), UI, join(dir, "out")], { cwd: root });
  if (p.exitCode !== 0) throw new Error("hosted build failed: " + p.stderr.toString());
  app = join(dir, "out", "app.js");
  console.log("hosted app.js " + statSync(app).size + " bytes, app.css " + statSync(join(dir, "out", "app.css")).size + " bytes");
});

type Run = { text: string; steps: string[]; gis: string[]; ops: string[]; keys: string[]; token: string | null; errors: string[] };
let n = 0;
function load(store: string, scenario: Record<string, unknown>): Run {
  const sc = join(dir, "sc-" + ++n + ".json");
  writeFileSync(sc, JSON.stringify(scenario));
  const p = Bun.spawnSync([process.execPath, join(import.meta.dir, "hosted-boot-run.ts"), UI, app, store, sc], { cwd: root });
  const line = p.stdout.toString().trim().split("\n").pop()!;
  if (p.exitCode !== 0 || !line?.startsWith("{")) throw new Error("page load failed: " + p.stderr.toString().slice(0, 2000));
  return JSON.parse(line);
}
const tab = (token?: string) => { const f = join(dir, "tab-" + ++n + ".json"); writeFileSync(f, JSON.stringify(token ? { [KEY]: token } : {})); return f; };
const ownerApp = (r: Run) => r.ops.some(o => o.startsWith("directory@ws1:bearer")) && !/Sign in with your/.test(r.text);

setDefaultTimeout(20_000);
describe.skipIf(!REAL)("hosted boot and reload (built app.js, fresh process per load)", () => {
  test("first visit: the sign-in screen, GIS initialised with no prompt, zero errors, nothing relayed", () => {
    const r = load(tab(), {});
    expect(r.errors).toEqual([]);
    expect(r.gis).toEqual(["initialize", "renderButton"]);
    expect(r.text).toContain("Sign in with your example.test account");
    expect(r.ops).toEqual([]);
  });
  test("a deployment without a Google Workspace domain asks for a Google account and gives Google no domain hint", () => {
    const r = load(tab(), { domain: "" });
    expect(r.errors).toEqual([]);
    expect(r.gis).toEqual(["initialize any account", "renderButton"]);
    expect(r.text).toContain("Sign in with your Google account. Only members a Factory admin invited can continue.");
  });
  test("signing in keeps the token in this tab's sessionStorage; the owner gets the real app", () => {
    const store = tab();
    const signedIn = tok(3600, "owner");
    // The button's sign-in arrives through the GIS callback (the fake GIS calls it on prompt, as an
    // expired-token load does), and the page writes the token to sessionStorage itself.
    let r = load(tab(tok(-60, "seed")), { renew: signedIn, session: [OWNER], waitMs: 900 });
    expect(r.token).toBe(signedIn);
    writeFileSync(store, JSON.stringify({ [KEY]: r.token }));
    r = load(store, { session: [OWNER] });
    expect(r.errors).toEqual([]);
    expect(ownerApp(r)).toBe(true);
    expect(r.ops[0]).toBe("GET /v1/session:bearer");
    expect(r.ops).toContain("session@ws1:bearer");
    expect(r.ops.some(o => o.startsWith("projects"))).toBe(false); // answered in the page, never relayed
    expect(r.ops.every(o => !o.endsWith(":credentials"))).toBe(true);
  });
  test("owner: 3 reloads in a row are restored with no GIS prompt and the same kept token", () => {
    const t = tok(3600, "owner3");
    const store = tab(t);
    for (let i = 0; i < 3; i++) {
      const r = load(store, { session: [OWNER] });
      expect(r.errors).toEqual([]);
      expect(r.gis).not.toContain("prompt");
      expect(r.gis).not.toContain("renderButton");
      expect(ownerApp(r)).toBe(true);
      expect(r.token).toBe(t);
    }
  });
  test("existing member on an older LM (no teammates' chats): restored to Settings and the Queue with no GIS prompt", () => {
    const t = tok(3600, "member");
    const r = load(tab(t), { session: [MEMBER], ops: { directory: NOT_REMOTE, factories: { status: 200, body: { factories: [] } } } });
    expect(r.errors).toEqual([]);
    expect(r.gis).not.toContain("prompt");
    expect(r.ops).toContain("factories@ws1:bearer");
    expect(r.ops.some(o => /^(detail|events|send)@/.test(o))).toBe(false);
    expect(r.text).toContain("Signed in as owner@example.test");
    expect(r.token).toBe(t);
  });
  test("a paired teammate (task 317): the whole app with the agents and chats, and none of the owner's controls", () => {
    const r = load(tab(tok(3600, "teammate")), { session: [MEMBER], email: "member@example.test", waitMs: 1200, ops: TEAMMATE, click: ["Settings"] });
    expect(r.errors).toEqual([]);
    expect(r.steps[0]).toContain("orchestrator");
    expect(r.steps[0]).toContain("Signed in as member@example.test");
    expect(r.steps[0]).toContain("Connect an account in Settings");
    expect(r.steps[0]).toContain("Queue");
    for (const gone of ["New session", "Start branch", "Model unavailable"]) expect(r.steps[0]).not.toContain(gone);
    expect(r.steps[1]).not.toContain("Remote access");
    const sent = new Set(r.ops.map(o => o.split("@")[0]));
    for (const op of ["directory", "detail", "events"]) expect(sent.has(op)).toBe(true);
    for (const op of ["host-stats", "approvals", "monitors", "machines", "model", "stop"]) expect(sent.has(op)).toBe(false);
  });
  test("a signed-in teammate who hasn't paired gets the enrollment code form, and pairing opens the app (task 317)", () => {
    const r = load(tab(tok(3600, "join")), { email: "member@example.test", waitMs: 1200, code: "fixture-code-0001",
      session: [{ status: 200, body: { mode: "signed-out", reason: "enrollment_required", owner: "none" } }, MEMBER],
      ops: { ...TEAMMATE, enroll: { status: 200, body: { mode: "member", principal: "user:member@example.test" } } }, click: ["Sign in"] });
    expect(r.errors).toEqual([]);
    expect(r.steps[0]).toContain("Enrollment code");
    expect(r.steps[0]).toContain("Request owner access to Fixture workspace");
    expect(r.ops.filter(o => o === "enroll@ws1:bearer").length).toBe(1);
    expect(r.ops.some(o => o.startsWith("sign-in"))).toBe(false);
    expect(r.steps[1]).toContain("orchestrator");
    expect(r.steps[1]).not.toContain("Enrollment code");
  });
  test("an older relay that refuses the session op: today's member view, not a blank page", () => {
    const r = load(tab(tok(3600, "old")), { session: [{ status: 403, body: { error: "That action isn't available remotely." } }],
      ops: { factories: { status: 200, body: { factories: [] } } } });
    expect(r.errors).toEqual([]);
    expect(r.ops).toContain("factories@ws1:bearer");
  });
  test("offline: the token is kept, \"Can't reach your Mac right now\" with Retry, and Retry recovers", () => {
    const t = tok(3600, "offline");
    const store = tab(t);
    let r = load(store, { me: ["network"] });
    expect(r.errors).toEqual([]);
    expect(r.text).toContain("Can't reach your Mac right now.");
    expect(r.token).toBe(t);
    r = load(store, { me: ["network", { status: 200, body: { email: "owner@example.test", workspaces: [{ id: "ws1", name: "Fixture workspace", online: true }] } }],
      session: [OWNER], click: ["Retry"] });
    expect(r.errors).toEqual([]);
    expect(ownerApp(r)).toBe(true);
    expect(r.token).toBe(t);
    // The relay swap gap: unreachable until the Mac turns on. Re-checked on its own every 15 s, token kept.
    r = load(store, { me: ["network", { status: 200, body: { email: "owner@example.test", workspaces: [{ id: "ws1", name: "Fixture workspace", online: true }] } }],
      session: [OWNER], waitMs: 15_800 });
    expect(r.errors).toEqual([]);
    expect(r.ops.filter(o => o === "GET /v1/session:bearer").length).toBe(2);
    expect(ownerApp(r)).toBe(true);
    expect(r.token).toBe(t);
    // A workspace reported offline is the same state.
    r = load(store, { me: [{ status: 200, body: { email: "owner@example.test", workspaces: [{ id: "ws1", name: "Fixture workspace", online: false }] } }] });
    expect(r.text).toContain("Can't reach your Mac right now.");
    expect(r.token).toBe(t);
    // 503 from the relay or connector is temporary too.
    r = load(store, { session: [{ status: 503, body: { error: "Can't reach your Mac right now." } }] });
    expect(r.text).toContain("Can't reach your Mac right now.");
    expect(r.token).toBe(t);
  }, 40_000);
  test("401 (revoked or invalid): the kept token is cleared and the sign-in screen shows", () => {
    const store = tab(tok(3600, "revoked"));
    const r = load(store, { session: [{ status: 401, body: { error: "Sign in again." } }] });
    expect(r.errors).toEqual([]);
    expect(r.token).toBeNull();
    expect(r.text).toContain("Sign in with your example.test account");
  });
  test("owner binding pending (v1.2 403): email, the server's text, its expiry and Check again; the token is kept", () => {
    const t = tok(3600, "pending");
    const store = tab(t);
    const pending = { status: 403, body: { code: "owner_binding_pending", error: "Approve this sign-in on your Mac: Settings → Remote access.",
      expiresAt: Date.now() + 9.5 * 60_000 } };
    let r = load(store, { session: [pending] });
    expect(r.errors).toEqual([]);
    expect(r.text).toContain("Signed in as owner@example.test.");
    expect(r.text).toContain("Approve this sign-in on your Mac: Settings → Remote access.");
    expect(r.text).toContain("This request expires in 10 min.");
    expect(r.text).not.toContain("Request owner access");
    expect(r.ops.some(o => o.startsWith("factories") || o.startsWith("owner-request"))).toBe(false);
    expect(r.token).toBe(t);
    r = load(store, { session: [pending, OWNER], click: ["Check again"] });
    // The pending answer, the Check again answer (owner), then the real app's own session read.
    expect(r.ops.filter(o => o.startsWith("session@ws1")).length).toBe(3);
    expect(ownerApp(r)).toBe(true);
    expect(r.errors).toEqual([]);
  });
  test("owner binding pending: re-asked every 5 s while visible, and the approval opens the real app on its own", () => {
    const pending = { status: 403, body: { code: "owner_binding_pending", error: "Approve this sign-in on your Mac: Settings → Remote access." } };
    const r = load(tab(tok(3600, "poll")), { session: [pending, OWNER], waitMs: 5800 });
    expect(r.errors).toEqual([]);
    expect(r.text).not.toContain("This request expires"); // no expiresAt, no expiry line
    expect(ownerApp(r)).toBe(true);
  }, 20_000);
  test("v1.3 unbound: Request owner access → pending with the code and expiry → Check again opens the real app", () => {
    const t = tok(3600, "request");
    const r = load(tab(t), {
      session: [{ status: 200, body: { mode: "signed-out", reason: "enrollment_required", owner: "none" } }, OWNER],
      ops: { "owner-request": { status: 202, body: { code: "owner_binding_pending", at: Date.now(), expiresAt: Date.now() + 9.5 * 60_000, check: "K7Q2" } } },
      click: ["Request owner access to Fixture workspace", "Check again"] });
    expect(r.errors).toEqual([]);
    expect(r.steps[0]).toContain("Signed in as owner@example.test.");
    expect(r.steps[0]).toContain("Request owner access to Fixture workspace");
    expect(r.steps[1]).toContain("Approve on your Mac: Settings → Remote access. Code K7Q2.");
    expect(r.steps[1]).toContain("This request expires in 10 min.");
    expect(r.ops.filter(o => o === "owner-request@ws1:bearer").length).toBe(1);
    expect(ownerApp(r)).toBe(true);
    expect(r.token).toBe(t);
  });
  test("v1.3: session says pending (no code): the pending page; an expired request offers the button again", () => {
    let r = load(tab(tok(3600, "pend2")), { session: [{ status: 200, body: { mode: "signed-out", reason: "enrollment_required", owner: "pending", expiresAt: Date.now() + 4.2 * 60_000 } }] });
    expect(r.errors).toEqual([]);
    expect(r.text).toContain("Approve on your Mac: Settings → Remote access.");
    expect(r.text).not.toContain("Code");
    expect(r.text).toContain("This request expires in 5 min.");
    r = load(tab(tok(3600, "expired-req")), {
      session: [{ status: 200, body: { mode: "signed-out", reason: "enrollment_required", owner: "none" } }],
      ops: { "owner-request": { status: 202, body: { code: "owner_binding_pending", expiresAt: Date.now() - 1000, check: "OLD1" } } },
      click: ["Request owner access to Fixture workspace"] });
    expect(r.errors).toEqual([]);
    expect(r.text).toContain("Request owner access to Fixture workspace");
    expect(r.text).not.toContain("OLD1");
  });
  test("v1.3: an older connector refuses owner-request: inline text under the button, never blank, never the member view", () => {
    const r = load(tab(tok(3600, "oldreq")), {
      session: [{ status: 200, body: { mode: "signed-out", reason: "enrollment_required", owner: "none" } }],
      ops: { "owner-request": { status: 403, body: { error: "That action isn't available remotely." } } },
      click: ["Request owner access to Fixture workspace"] });
    expect(r.errors).toEqual([]);
    expect(r.text).toContain("Request owner access to Fixture workspace");
    expect(r.text).toContain("Owner access isn't available yet on this connection.");
    expect(r.ops.some(o => o.startsWith("factories"))).toBe(false);
  });
  test("the page never sends a remotely refused op (remote-owner*, remote-connector*, sign-in, sign-out, projects)", () => {
    const loads = [load(tab(tok(3600, "never1")), { session: [OWNER] }), load(tab(tok(3600, "never2")), { session: [MEMBER], ops: { directory: NOT_REMOTE, factories: { status: 200, body: { factories: [] } } } })];
    for (const r of loads) expect(r.ops.filter(o => /^(remote-owner|remote-connector|sign-in|sign-out|projects)/.test(o))).toEqual([]);
    for (const r of loads) expect(r.errors).toEqual([]);
  });
  test("429: \"Too many requests are waiting on this Mac\" with Retry; the token is kept", () => {
    const t = tok(3600, "busy");
    const r = load(tab(t), { session: [{ status: 429, body: { error: "Rate limited." } }] });
    expect(r.errors).toEqual([]);
    expect(r.text).toContain("Too many requests are waiting on this Mac. Try again in a few minutes.");
    expect(r.text).toContain("Retry");
    expect(r.token).toBe(t);
  });
  test("an older connector's signed-out answer: today's member view (enrollment check), never a sign-in loop", () => {
    const t = tok(3600, "oldsignedout");
    const r = load(tab(t), { session: [{ status: 200, body: { mode: "signed-out", reason: "Sign in as a member to continue." } }],
      ops: { factories: { status: 200, body: { factories: [] } } } });
    expect(r.errors).toEqual([]);
    expect(r.ops).toContain("factories@ws1:bearer");
    expect(r.token).toBe(t);
  });
  test("an expired kept token: Reconnecting… and a silent GIS renewal, which restores the owner app", () => {
    const store = tab(tok(-60, "expired"));
    const renewed = tok(3600, "renewed");
    const r = load(store, { renew: renewed, session: [OWNER], waitMs: 900 });
    expect(r.errors).toEqual([]);
    expect(r.gis.slice(0, 3)).toEqual(["initialize", "renderButton", "prompt"]);
    expect(r.token).toBe(renewed);
    expect(ownerApp(r)).toBe(true);
  });
  test("an expired kept token whose renewal fails: the sign-in screen", () => {
    const r = load(tab(tok(-60, "expired2")), {});
    expect(r.errors).toEqual([]);
    expect(r.gis).toContain("prompt");
    expect(r.text).toContain("Sign in with your example.test account");
    expect(r.ops).toEqual([]);
  });
  test("Sign out clears the kept token and calls disableAutoSelect; the next load doesn't re-enter", () => {
    const store = tab(tok(3600, "logout"));
    let r = load(store, { session: [MEMBER], ops: { factories: { status: 200, body: { factories: [] } } }, click: ["Sign out"] });
    expect(r.errors).toEqual([]);
    expect(r.gis).toContain("disableAutoSelect");
    expect(r.token).toBeNull();
    expect(r.keys).not.toContain(KEY);
    r = load(store, { session: [OWNER] });
    expect(r.gis).not.toContain("prompt");
    expect(r.ops).toEqual([]);
    expect(r.text).toContain("Sign in with your example.test account");
  });
});

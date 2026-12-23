// #1886 (r8/r10): the hosted owner app reopens the chat this tab had open after a reload, for the
// same verified account only. The BUILT app.js, one fresh bun process per page load (hosted-boot-run.ts)
// against one persisted sessionStorage file; fake GIS and relay; synthetic tokens and addresses.
// The page's every <h1>, in order, is recorded, so a chat shown even for one commit would be listed.
// Explicit sign-out in the owner app is its own commit; here a sign-in ends by a 401.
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
if (!REAL) console.log("SKIP hosted remember: " + modules + " is missing, symlinked or has no happy-dom");

const KEY = "loxomi.remote.idToken";
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
const tok = (tag: string) => b64({ alg: "none" }) + "." + b64({ exp: Math.floor(Date.now() / 1000) + 3600, sub: "fixture-" + tag }) + ".fixture";
const OWNER = { status: 200, body: { mode: "owner" } };
const CHAT = { history: 2, live: 0, liveEveryMs: 60_000, extra: ["s_fixture2"] };

let dir = "", app = "";
beforeAll(() => {
  if (!REAL) return;
  dir = scratch("remember-");
  const p = Bun.spawnSync([process.execPath, join(root, "packages/remote/scripts/bundle-hosted.ts"), UI, join(dir, "out")], { cwd: root });
  if (p.exitCode !== 0) throw new Error("hosted build failed: " + p.stderr.toString());
  app = join(dir, "out", "app.js");
});
type Run = { text: string; ops: string[]; opened: string[]; headings: string[]; keys: string[]; token: string | null; errors: string[] };
let n = 0;
function load(store: string, scenario: Record<string, unknown>): Run {
  const sc = join(dir, "sc-" + ++n + ".json");
  writeFileSync(sc, JSON.stringify({ waitMs: 1500, chat: CHAT, ...scenario }));
  const p = Bun.spawnSync([process.execPath, join(import.meta.dir, "hosted-boot-run.ts"), UI, app, store, sc], { cwd: root });
  const line = p.stdout.toString().trim().split("\n").pop()!;
  if (p.exitCode !== 0 || !line?.startsWith("{")) throw new Error("page load failed: " + p.stderr.toString().slice(0, 2000));
  return JSON.parse(line);
}
const tab = (token: string) => { const f = join(dir, "tab-" + ++n + ".json"); writeFileSync(f, JSON.stringify({ [KEY]: token })); return f; };
const saved = (r: Run) => r.keys.filter(k => k.startsWith("loxomi.remember."));
// Account A opens the second chat in a fresh tab; that choice is what a reload should bring back.
function chooseSecond(tag: string) {
  const store = tab(tok(tag));
  const r = load(store, { session: [OWNER], click: ["Session fixture2"] });
  expect(r.errors).toEqual([]);
  expect(r.opened).toEqual(["s_fixture1", "s_fixture2"]);
  expect(saved(r)).toHaveLength(1);
  return store;
}

setDefaultTimeout(60_000);
describe.skipIf(!REAL)("hosted reload keeps the chat, for the same verified account only", () => {
  test("same account: after a reload the chosen chat opens directly; the default chat is never opened or shown", () => {
    const store = chooseSecond("same");
    for (let i = 0; i < 2; i++) {
      const r = load(store, { session: [OWNER] });
      expect(r.errors).toEqual([]);
      expect(r.opened).toEqual(["s_fixture2"]);
      expect(r.headings).toContain("Session fixture2");
      expect(r.headings).not.toContain("Session fixture1");
      expect(r.text).toContain("s_fixture2 history.");
      expect(r.text).not.toContain("Fixture history 1.");
    }
  });
  test("saved key names carry no address, and nothing else is written", () => {
    const store = chooseSecond("keys");
    const kept: Record<string, string> = JSON.parse(readFileSync(store, "utf8"));
    const keys = Object.keys(kept).filter(k => k !== KEY);
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatch(/^loxomi\.remember\.[a-z0-9]+\.[a-z0-9]+\.chat\.ws1$/);
    expect(kept[keys[0]!]).toBe("s_fixture2");
    expect(JSON.stringify(Object.keys(kept))).not.toContain("example.test");
  });
  test("another account in the same tab (A never signed out): nothing restored, A's chat never requested or shown", () => {
    const store = chooseSecond("first");
    const kept = JSON.parse(readFileSync(store, "utf8"));
    writeFileSync(store, JSON.stringify({ ...kept, [KEY]: tok("second") }));   // B's sign-in replaced A's token
    const r = load(store, { session: [OWNER], email: "second@example.test" });
    expect(r.errors).toEqual([]);
    expect(r.opened).toEqual(["s_fixture1"]);
    expect(r.headings).not.toContain("Session fixture2");
    expect(r.text).not.toContain("s_fixture2 history.");
    expect(saved(r)).toEqual(Object.keys(kept).filter(k => k.startsWith("loxomi.remember.")));   // A's stays A's, unread
  });
  test("a sign-in that ends (401) forgets the saved chat; signing in again starts from the default", () => {
    const store = chooseSecond("ended");
    let r = load(store, { me: [{ status: 401, body: { error: "Sign in again." } }] });
    expect(r.errors).toEqual([]);
    expect(r.text).toContain("Sign in with your example.test account");
    expect(r.token).toBeNull();
    expect(saved(r)).toEqual([]);
    r = load(store, { waitMs: 600, signIn: tok("ended-again"), watchMs: 1500, session: [OWNER] });
    expect(r.errors).toEqual([]);
    expect(r.opened).toEqual(["s_fixture1"]);
    expect(r.headings).not.toContain("Session fixture2");
  });
});

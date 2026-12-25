// #1886 r16: every op the hosted page can send either passes the relay's gate (policy.ts relayOp,
// relay candidate b4b0bfd, in the release pin f1d37ad) or never leaves the page under its own name:
// `projects` is answered from GET /v1/session, a member's `sign-in` goes out as the adapter's `enroll`
// (hosted/client.ts), and the rest of auth.ts LOCAL_ONLY is refused in the page.
// #2600: usage sign-ins (#2442) are managed on the Mac. Their ops ship in app.js (the Settings code that
// holds them is bundled). Task 33: the steps of a sign-in (start, status, code, cancel) work from any
// browser through Claude's code page, so they are relayed; the page and the relay still refuse remove. The first suite below calls the page's relay() directly and needs no build.
// The op names come from the BUILT app.js, the bytes that ship: every `op:` value in it, literals and
// both arms of a ternary, kept when the same name is a string in this app's or the hosted entry's
// source (so a bundled library's own `op:` can't count). One op is sent through a variable, the member
// adapter's task-message pass-through, and that name is itself a literal elsewhere in the bundle.
// The policy is read from the UI root's own tree (packages/remote/.test-ui-root, as the other hosted
// suites do). A tree from before the relay (no relayOp) skips, and says so.
import { beforeAll, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { HostError, LOCAL_ONLY, REFUSED, relay, setToken } from "../hosted/auth";
import { scratch } from "./tmp";

const root = join(import.meta.dir, "..", "..", "..");
const uiFile = join(import.meta.dir, "..", ".test-ui-root");
const UI = existsSync(uiFile) ? readFileSync(uiFile, "utf8").trim() : join(root, "apps/factory-ui");
const modules = join(UI, "node_modules");
const REAL = existsSync(modules) && !lstatSync(modules).isSymbolicLink();
const policyFile = resolve(UI, "..", "..", "packages/remote/src/policy.ts");
type Policy = { relayOp?: (op: unknown) => boolean; OWNER_OPS?: Set<string>; REMOTE_OPS?: Set<string>; PUBLIC_OPS?: Set<string> };
const policy: Policy = existsSync(policyFile) ? await import(policyFile) : {};
const RELAY = typeof policy.relayOp === "function";
if (!REAL) console.log("SKIP hosted ops: " + modules + " is missing or symlinked");
else if (!RELAY) console.log("SKIP hosted ops: " + policyFile + " has no relayOp (a tree from before the relay); point .test-ui-root at one with it");

// Never relayed under these names: projects (answered from /v1/session), sign-in (a member's goes
// out as enroll, which the relay allows) and sign-out. Plus removing a usage sign-in (#2600). The four
// steps of a sign-in are relayed (task 33).
const PAGE = ["projects", "sign-in", "sign-out", "join-step", "join-retry", "join-cancel", "join-again", "team-now", "team-check", "team-leave"];
const USAGE = ["usage-signin-remove"];
const SIGNIN = ["usage-signin-start", "usage-signin-status", "usage-signin-code", "usage-signin-cancel"];

describe("the page refuses removing a usage sign-in before any relay call (#2600); the sign-in itself is relayed (task 33)", () => {
  test("relay() throws the 403 local_only refusal for remove and never fetches; the sign-in steps and an ordinary op do fetch", async () => {
    const g = globalThis as { LOXOMI_REMOTE?: unknown };
    const saved = { remote: g.LOXOMI_REMOTE, fetch: globalThis.fetch };
    const sent: string[] = [];
    g.LOXOMI_REMOTE = { relayUrl: "https://relay.invalid", clientId: "synthetic-client", domain: "example.test" };
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body ?? "{}")).op);
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    setToken("synthetic.token.value");   // signed in, so only LOCAL_ONLY stands between these ops and fetch
    try {
      for (const op of USAGE) {
        const err = await relay("/v1/factory", { op, id: "u1", project: "p1", factory: "f1" }).then(() => null, (e: unknown) => e);
        expect([op, err instanceof HostError, (err as HostError)?.status, (err as HostError)?.message, (err as HostError)?.code])
          .toEqual([op, true, 403, REFUSED, "local_only"]);
      }
      expect(sent).toEqual([]);
      for (const op of SIGNIN) await relay("/v1/factory", { op, id: "u1", project: "p1", factory: "f1" });
      await relay("/v1/factory", { op: "tasks", project: "p1" });
      expect(sent).toEqual([...SIGNIN, "tasks"]);
    } finally {
      setToken(null);
      g.LOXOMI_REMOTE = saved.remote;
      globalThis.fetch = saved.fetch;
    }
  });
});

// String literals in the sources that ship in the hosted bundle (the app's own files and the entry).
function sourceStrings(): Set<string> {
  const names = new Set<string>();
  const dirs = [join(UI, "app"), join(UI, "lib"), join(root, "packages/remote/hosted")];
  for (const dir of dirs) for (const e of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!e.isFile() || !/\.tsx?$/.test(e.name)) continue;
    for (const m of readFileSync(join(e.parentPath, e.name), "utf8").matchAll(/["']([a-z][a-z0-9-]*)["']/g)) names.add(m[1]!);
  }
  return names;
}

let shipped: string[] = [];
let dynamic: string[] = [];
beforeAll(() => {
  if (!REAL || !RELAY) return;
  const dir = scratch("ops-");
  const p = Bun.spawnSync([process.execPath, join(root, "packages/remote/scripts/bundle-hosted.ts"), UI, join(dir, "out")], { cwd: root });
  if (p.exitCode !== 0) throw new Error("hosted build failed: " + p.stderr.toString());
  const js = readFileSync(join(dir, "out", "app.js"), "utf8");
  const known = sourceStrings();
  const names = new Set<string>();
  // A key only. The minifier can also name a variable "op", as in x?op:"right".
  for (const m of js.matchAll(/(?<=[{,])op:([^,}]{1,120})/g)) {
    const literals = [...m[1]!.matchAll(/"([a-z][a-z0-9-]*)"/g)].map(x => x[1]!).filter(n => known.has(n));
    if (literals.length) for (const n of literals) names.add(n);
    else if (/^[A-Za-z_$][\w$]*$/.test(m[1]!.trim())) dynamic.push(m[1]!.trim());
  }
  shipped = [...names].sort();
});

describe.skipIf(!REAL || !RELAY)("every op the hosted page can send is relayable or never leaves the page", () => {
  test("the scan found the app's ops (sanity), including both arms of its ternaries", () => {
    for (const op of ["session", "owner-request", "directory", "events", "detail", "send", "approvals", "tasks", "factories",
      "configure", "create", "session-effort", "effort-choice", "projects"]) expect(shipped).toContain(op);
    expect(dynamic.length).toBeLessThanOrEqual(1);   // the member adapter's task-message pass-through
  });
  test("each shipped op passes relayOp, or is answered or refused in the page", () => {
    const page = shipped.filter(op => LOCAL_ONLY.test(op));
    const relayed = shipped.filter(op => !LOCAL_ONLY.test(op));
    expect(relayed.filter(op => !policy.relayOp!(op))).toEqual([]);
    // The page-handled set is exactly PAGE plus whichever usage sign-in ops this tree ships (none before #2442).
    const usage = shipped.filter(op => USAGE.includes(op));
    expect(shipped.filter(op => op.startsWith("usage-signin-") && !USAGE.includes(op) && !SIGNIN.includes(op))).toEqual([]);
    expect(page.sort()).toEqual([...PAGE, ...usage].sort());
    for (const op of shipped.filter(op => SIGNIN.includes(op))) expect([op, policy.relayOp!(op)]).toEqual([op, true]);
    expect(policy.relayOp!("enroll")).toBe(true);
    console.log("relayed " + relayed.length + ": " + relayed.join(" "));
    console.log("page " + page.length + ": " + page.join(" ") + "; dynamic " + dynamic.length);
  });
  test("the page and the relay agree on what never leaves the Mac", () => {
    for (const op of [...PAGE, "remote-owner", "remote-owner-approve", "remote-owner-revoke",
      "remote-connector", "remote-connector-set", ...USAGE]) {
      expect([op, LOCAL_ONLY.test(op)]).toEqual([op, true]);
      expect([op, policy.relayOp!(op)]).toEqual([op, false]);
    }
  });
});

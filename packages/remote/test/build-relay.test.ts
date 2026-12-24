// Task 332: what a remote access host runs, as build-relay.ts writes it: relay.js and page/, from
// one set of public values, copied anywhere and run with Bun alone. With LM_DOCKER=1 the same
// checks also run against the container packages/remote/Dockerfile builds. Loopback only.
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import { cpSync, existsSync, lstatSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Connector } from "../src/connector";
import { probeRemote } from "../src/probes";
import { CLIENT_ID } from "./fixtures";
import { scratch } from "./tmp";

const pkg = join(import.meta.dir, "..");
const modules = join(pkg, "../../apps/factory-ui/node_modules");
const READY = existsSync(join(modules, "react")) && !lstatSync(modules).isSymbolicLink();
if (!READY) console.log("SKIP relay artifact: needs apps/factory-ui's own node_modules (npm ci)");
setDefaultTimeout(120_000);

const PAGE = "https://lm.example.test", W = "a".repeat(64), SECRET = "connector-secret-0123456789abcdef-0123456789";
const PATHS = { PATH: "/usr/bin:/bin", HOME: "/nonexistent" };
const build = (out: string, values: Record<string, string>) => {
  const p = Bun.spawnSync([process.execPath, join(pkg, "scripts/build-relay.ts"), out], { cwd: scratch("cwd-"), env: { ...PATHS, ...values } });
  return { code: p.exitCode, text: p.stdout.toString() + p.stderr.toString() };
};
const RELAY = { REMOTE_GOOGLE_CLIENT_ID: CLIENT_ID, REMOTE_SIGN_IN: "invited", REMOTE_ALLOWED_ORIGIN: PAGE,
  REMOTE_CONNECTORS: JSON.stringify([{ id: "home", secretSha256: createHash("sha256").update(SECRET).digest("hex"), workspaces: [{ id: W, name: "Work" }] }]) };
const freePort = () => { const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() }); const p = s.port!; s.stop(true); return p; };
/** The settings file from docs/REMOTE-HOSTING.md: one per line, no quotes around the values. */
const envFile = (values: Record<string, string>) => {
  const file = join(scratch("env-"), "relay.env");
  writeFileSync(file, Object.entries(values).map(([k, v]) => `${k}=${v}\n`).join(""));
  return file;
};
const undo: (() => unknown)[] = [];
afterAll(async () => { for (const f of undo.reverse()) await f(); });

/** The page, the refusals and the CORS answer through "the public address", then a connector. */
async function serves(port: number) {
  const at = `http://127.0.0.1:${port}`;
  const transport = ((url: string, init?: RequestInit) => fetch(url.replace(PAGE, at), init)) as typeof fetch;
  for (let i = 0; i < 100 && !(await fetch(at + "/healthz").catch(() => null))?.ok; i++) await Bun.sleep(100);
  expect((await probeRemote({ page: PAGE, transport })).filter(p => !p.ok)).toEqual([]);
  const events: string[] = [];
  const connector = new Connector({ relayUrl: `ws://127.0.0.1:${port}/v1/connect`, allowInsecureRelay: true, connectorId: "home", secret: SECRET, workspaces: [W],
    verify: async () => { throw new Error("no sign-in here"); }, baseFor: async () => "", log: (event: string) => { events.push(event); } });
  await connector.start();
  connector.stop();
  expect(events).toContain("relay.open");
}

let out = "";
test.skipIf(!READY)("writes relay.js and page/, and both run from another directory with only Bun and the documented settings", async () => {
  out = scratch("artifact-");
  const values = join(scratch("values-"), "remote.json"); // what remote.local.json holds
  writeFileSync(values, JSON.stringify({ relayUrl: PAGE.replace("https:", "wss:") + "/v1/connect", connectorId: "home", googleClientId: CLIENT_ID, ownerEmail: "owner@example.com" }));
  const built = build(out, { REMOTE_PUBLIC_CONFIG: values });
  expect([built.code, built.text]).toEqual([0, `build-relay: wrote relay.js and page/ to ${out}\n`]);
  expect(readdirSync(out).sort()).toEqual(["page", "relay.js"]);
  expect(readFileSync(join(out, "relay.js"), "utf8")).not.toContain(pkg);
  const moved = scratch("moved-"), port = freePort();
  cpSync(out, moved, { recursive: true });
  const child = Bun.spawn([process.execPath, "--env-file=" + envFile({ ...RELAY, REMOTE_WEB_DIR: join(moved, "page"), PORT: String(port) }), "relay.js"], { cwd: moved, env: PATHS, stdout: "ignore", stderr: "ignore" });
  undo.push(async () => { child.kill(); await child.exited; });
  await serves(port);
});

test.skipIf(!READY)("refuses to build a relay whose page has no values", () => {
  // An empty values file stands in for a fresh clone, whatever this checkout has.
  const empty = join(scratch("values-"), "remote.json");
  writeFileSync(empty, JSON.stringify({ relayUrl: "", connectorId: "", googleClientId: "", workspaceDomain: "" }));
  const r = build(scratch("artifact-"), { REMOTE_PUBLIC_CONFIG: empty });
  expect(r.code).toBe(1);
  expect(r.text).toContain("build-relay: no public values.");
});

test.skipIf(!READY || !process.env.LM_DOCKER)("the container serves the same", async () => {
  const docker = (...args: string[]) => { const p = Bun.spawnSync(["docker", ...args]); return { code: p.exitCode, text: (p.stdout.toString() + p.stderr.toString()).trim() }; };
  const tag = "lm-relay-test-" + process.pid, port = freePort();
  expect(docker("build", "-q", "-f", join(pkg, "Dockerfile"), "-t", tag, out)).toMatchObject({ code: 0 });
  undo.push(() => docker("rmi", "-f", tag));
  expect(docker("run", "-d", "--name", tag, "--env-file", envFile(RELAY), "-p", `127.0.0.1:${port}:8787`, tag)).toMatchObject({ code: 0 });
  undo.push(() => docker("rm", "-f", tag));
  await serves(port);
  expect(docker("exec", tag, "id", "-un").text).toBe("bun");
});

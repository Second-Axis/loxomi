// `lm remote local start|stop|status` (task 332): what it writes, what it prints and when it says
// something is wrong. A temp settings directory and a fake LM; nothing is started or contacted.
import { afterAll, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { enableConnector, readConnectorConfig, writeConnectorStatus, type ConnectorState } from "../../remote/src/connectorConfig";
import { workspaceId } from "../src/agentStore";
import { localStatus, remoteCommand, usage } from "../src/remoteCommand";

/** Only a real hang reaches it: a busy Mac runs these tests many times slower (task 1239). */
setDefaultTimeout(60_000);

const root = mkdtempSync(join(tmpdir(), "remote-command-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const ID = "123-abc.apps.googleusercontent.com", PAGE = "https://lm.example.test";
const HOSTED = { relayUrl: "wss://relay.example.test/v1/connect", connectorId: "home", googleClientId: ID, workspaceDomain: "example.test" };

/** A settings directory, a project and an LM that answers each new config with `state`. */
function setup(state: ConnectorState | null = "connected", detail = "Connected to the relay.", probes = true) {
  const base = mkdtempSync(join(root, "case-")), dir = join(base, "remote"), project = join(base, "alpha"), valuesDir = join(base, "values");
  for (const d of [dir, project, valuesDir]) mkdirSync(d, { mode: 0o700 });
  writeFileSync(join(valuesDir, "remote.public.json"), JSON.stringify({ version: 1, relayUrl: "", connectorId: "", googleClientId: "", workspaceDomain: "" }));
  const lines: string[] = [], asked: string[] = [];
  const transport = (async (url: string, init?: RequestInit) => {
    asked.push(url);
    const { pathname, origin } = new URL(url), h = new Headers(init?.headers);
    if (!probes && origin === PAGE) throw new Error("connection refused");
    const cors = { "access-control-allow-origin": PAGE };
    if (pathname === "/healthz") return new Response("ok");
    if (pathname === "/") return new Response('<div id="root"></div>');
    if (pathname === "/config.js") return new Response(`window.LOXOMI_REMOTE = Object.freeze(${JSON.stringify({ relayUrl: PAGE, clientId: ID, domain: "" })});`);
    if (h.get("origin") && h.get("origin") !== PAGE) return new Response("{}", { status: 403 });
    return new Response("{}", { status: 401, headers: cors });
  }) as unknown as typeof fetch;
  const run = async (...args: string[]) => {
    lines.length = 0;
    const lm = state && setTimeout(() => writeConnectorStatus({ version: 1, state, detail, since: new Date().toISOString(), host: 1 }, dir), 20);
    const code = await remoteCommand(args, { dir, cwd: project, valuesDir, out: l => lines.push(l), transport, waitMs: 600, alive: () => true });
    if (lm) clearTimeout(lm);
    return { code, text: lines.join("\n") };
  };
  return { dir, project, valuesDir, run, asked };
}

test("start with an owner email: binds 127.0.0.1:8787, serves this project, and prints what to forward and the Google origin", async () => {
  const s = setup();
  const r = await s.run("local", "start", "--url", PAGE, "--google-client-id", ID, "--owner", "Me@Example.com");
  expect(readConnectorConfig(s.dir)).toEqual({ version: 1, enabled: true, relayUrl: "ws://127.0.0.1:8787/v1/connect", connectorId: "local", workspaces: [workspaceId(s.project)],
    googleClientId: ID, workspaceDomain: "", ownerEmail: "me@example.com", local: { publicUrl: PAGE, host: "127.0.0.1", port: 8787 } });
  expect(r.code).toBe(0);
  for (const line of [`Forward it to   http://127.0.0.1:8787   (the relay answers there)`, `Google origin   ${PAGE}`, "me@example.com and your Factory teammates", "State           connected"]) expect(r.text).toContain(line);
  expect(r.text.match(/^ {2}ok {3}/gm)).toHaveLength(8);
  expect(r.text).not.toContain("FAIL");
  expect(r.text).not.toContain(readFileSync(join(s.dir, "connector.secret"), "utf8"));
});

test("start again reuses what was left out; --domain and --owner replace each other; host and port are the user's choice", async () => {
  const s = setup();
  await s.run("local", "start", "--url", PAGE, "--google-client-id", ID, "--owner", "me@example.com");
  await s.run("local", "start", "--port=9000", "--host", "0.0.0.0");
  expect(readConnectorConfig(s.dir)).toMatchObject({ ownerEmail: "me@example.com", local: { publicUrl: PAGE, host: "0.0.0.0", port: 9000 } });
  expect((await localStatus(s.dir, { transport: (async () => new Response("")) as unknown as typeof fetch }))?.forwardTo).toBe("http://127.0.0.1:9000");
  await s.run("local", "start", "--domain", "example.test");
  expect(readConnectorConfig(s.dir)).toMatchObject({ workspaceDomain: "example.test" });
  expect(readConnectorConfig(s.dir)).not.toHaveProperty("ownerEmail");
  await s.run("local", "start", "--owner", "me@example.com");
  expect(readConnectorConfig(s.dir)).toMatchObject({ workspaceDomain: "", ownerEmail: "me@example.com" });
});

test("the Google client and domain default to this copy's own values; stop goes back to the hosted settings exactly", async () => {
  const s = setup();
  writeFileSync(join(s.valuesDir, "remote.local.json"), JSON.stringify({ version: 1, ...HOSTED }));
  enableConnector(workspaceId(s.project), HOSTED, s.dir);
  const before = readFileSync(join(s.dir, "connector.json"), "utf8");
  expect((await s.run("local", "stop")).text).toBe("The relay on this machine isn't in use. Nothing changed.");
  expect((await s.run("local", "status")).text).toContain("isn't set up");
  expect(readFileSync(join(s.dir, "connector.json"), "utf8")).toBe(before);
  expect((await s.run("local", "start", "--url", PAGE)).code).toBe(0);
  expect(readConnectorConfig(s.dir)).toMatchObject({ workspaceDomain: "example.test", googleClientId: ID, connectorId: "local" });
  const r = await s.run("local", "stop");
  expect(r).toEqual({ code: 0, text: `Stopped the relay on this machine. Back to ${HOSTED.relayUrl}, remote access on, as before.` });
  expect(readFileSync(join(s.dir, "connector.json"), "utf8")).toBe(before);
  // Off: status still says what it would use, and probes nothing.
  s.asked.length = 0;
  const off = await s.run("local", "status");
  expect(off.code).toBe(0);
  expect(off.text).toContain("off. The relay on this machine is off.");
  expect(s.asked).toEqual([]);
});

test("--google-mac-client: takes both values from Google's file, prints neither, keeps them on later starts, and refuses a web client's file", async () => {
  const s = setup(), secret = ["GOCSPX", "fixture", "0123456789abcdef"].join("-"); // gitleaks:allow (fake test fixture)
  const file = (kind: string) => { writeFileSync(join(s.project, kind + ".json"), JSON.stringify({ [kind]: { client_id: "123-mac.apps.googleusercontent.com", client_secret: secret } })); return kind + ".json"; };
  const start = ["local", "start", "--url", PAGE, "--google-client-id", ID, "--owner", "me@example.com"];
  const web = await s.run(...start, "--google-mac-client", file("web"));
  expect([web.code, web.text]).toEqual([1, "That file is for a web client. Create a client of type Desktop app and use its file."]);
  expect(existsSync(join(s.dir, "connector.json"))).toBe(false);
  expect((await s.run(...start, "--google-mac-client", "none.json")).text).toContain("Can't read ");
  const r = await s.run(...start, "--google-mac-client", file("installed"));
  const later = await s.run("local", "start", "--port", "9000"), status = await s.run("local", "status", "--json");
  expect(readConnectorConfig(s.dir)).toMatchObject({ nativeClientId: "123-mac.apps.googleusercontent.com", nativeClientSecret: secret, local: { port: 9000 } });
  for (const said of [r, later, status]) { expect(said.code).toBe(0); expect(said.text).not.toContain(secret); expect(said.text).not.toContain("123-mac"); }
});

test("missing or wrong input: one plain sentence, exit 1, nothing written", async () => {
  const s = setup();
  const cases: [string[], string][] = [
    [[], "--url https://HOST"],
    [["--url", PAGE], "--google-client-id"],
    [["--url", PAGE, "--google-client-id", ID], "Say who may sign in"],
    [["--url", PAGE, "--google-client-id", ID, "--owner", "a@b.co", "--domain", "b.co"], "not both"],
    [["--url", "http://lm.example.test", "--google-client-id", ID, "--owner", "a@b.co"], "https address"],
    [["--url", PAGE, "--google-client-id", ID, "--owner", "a@b.co", "--port", "x"], "1–65535"],
    [["--url", PAGE, "--google-client-id", ID, "--owner", "a@b.co", "--project", "/nope/nope"], "No such project"],
    [["--url"], "Missing value for --url"],
    [["--tunnel", "x"], "Unknown option --tunnel"],
  ];
  for (const [args, why] of cases) {
    const r = await s.run("local", "start", ...args);
    expect([args, r.code]).toEqual([args, 1]);
    expect(r.text).toContain(why);
    expect(existsSync(join(s.dir, "connector.json"))).toBe(false);
  }
  expect(await s.run("local", "--help")).toEqual({ code: 0, text: usage() });
  expect((await s.run("nope")).code).toBe(1);
});

test("problems are named: no LM running, an older LM, a port in use, a front that doesn't reach the relay", async () => {
  const args = ["local", "start", "--url", PAGE, "--google-client-id", ID, "--owner", "me@example.com"];
  const none = await setup(null).run(...args);
  expect(none.code).toBe(1);
  expect(none.text).toContain("agents start");
  const old = await setup("error", "connector.json: relayUrl must be wss://").run(...args);
  expect([old.code, old.text.includes("older than this version")]).toEqual([1, true]);
  const busy = await setup("restarting", "The relay on this machine stopped: port 8787 is already in use. Restarting it.").run(...args);
  expect([busy.code, busy.text.includes("port 8787 is already in use")]).toEqual([1, true]);
  const front = setup("connected", "Connected to the relay.", false);
  const r = await front.run(...args);
  expect(r.code).toBe(1);
  expect(r.text).toContain(`The relay is up here, but ${PAGE} doesn't reach it. Point your reverse proxy or tunnel at http://127.0.0.1:8787.`);
  const json = JSON.parse((await front.run("local", "status", "--json")).text) as { ok: boolean; relayHere: boolean; googleOrigin: string; probes: { ok: boolean }[] };
  expect(json).toMatchObject({ ok: false, relayHere: true, googleOrigin: PAGE });
  expect(json.probes.every(p => !p.ok)).toBe(true);
});

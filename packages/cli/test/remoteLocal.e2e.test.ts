// Task 332, end to end: `lm remote local start` on a throwaway LM host, behind a scratch HTTPS
// front (self-signed, loopback, plain request forwarding, no WebSockets), with a fixture Google
// issuer. The owner and an invited teammate use personal Google accounts and reach the host
// through the public address; a stranger doesn't; stop puts the earlier settings back.
//
// Real: the lm command, the agent host, its supervisor, the relay and connector processes, the
// built page. Fake: Google's key endpoint (a Bun preload in the scratch project), and Google's
// sign-in script in the browser part. Own HOME and ports; only processes in the scratch dir are stopped.
// The browser part runs with LM_PLAYWRIGHT=<path to playwright-core>, headless Chrome.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GOOGLE_JWKS } from "../../remote/src/google";
import { approveOwner, ownerState } from "../../remote/src/owner";
import { CLIENT_ID, issuer } from "../../remote/test/fixtures";
import { workspaceId } from "../src/agentStore";

const repo = join(import.meta.dir, "../../..");
const modules = join(repo, "apps/factory-ui/node_modules");
const READY = process.platform === "darwin" && existsSync(join(modules, "react")) && !lstatSync(modules).isSymbolicLink();
if (!READY) console.log("SKIP local remote access: needs macOS and apps/factory-ui's own node_modules (npm ci)");
const run = test.skipIf(!READY);
setDefaultTimeout(60_000);

const OWNER = "owner@example.com", MATE = "teammate@example.com", STRANGER = "stranger@example.com";
const base = realpathSync(mkdtempSync(join(tmpdir(), "lm-local-")));
const home = join(base, "home"), project = join(base, "alpha"), remote = join(home, ".loxomi", "remote"), cert = join(base, "cert.pem"), key = join(base, "key.pem");
// Earlier hosted settings, switched off: nothing here ever dials that relay.
const HOSTED = JSON.stringify({ version: 1, enabled: false, relayUrl: "wss://relay.corp.example.com/v1/connect", connectorId: "home", workspaces: [workspaceId(project)],
  googleClientId: CLIENT_ID, workspaceDomain: "corp.example.com" }, null, 2) + "\n";
const env = { HOME: home, USER: "owner", PATH: [join(base, "bin"), "/usr/bin", "/bin"].join(":"), TMPDIR: base, NODE_EXTRA_CA_CERTS: cert };
const iss = await issuer();
// aud: the Google client the sign-in went through. The page's, or LM.app's own (task 993).
const MAC_ID = "1234-mac.apps.googleusercontent.com", MAC_SECRET = ["GOCSPX", "fixture", "0123456789abcdef"].join("-"); // gitleaks:allow (fake test fixture)
const google = (email: string, aud = CLIENT_ID) => iss.token(email, { hd: undefined, aud });
const freePort = () => { const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() }); const p = s.port!; s.stop(true); return p; };
const relayPort = READY ? freePort() : 0;
let front: ReturnType<typeof Bun.serve>, PAGE = "", workspace = "";
const say = (line: string) => { if (process.env.LM_PROOF) console.log(line); };

async function lm(...args: string[]) {
  const p = Bun.spawn([join(repo, "loxomi"), ...args], { cwd: project, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  say(`$ lm ${args.join(" ")}\n${(out + err).trimEnd()}\n(exit ${code})\n`);
  return { code, text: out + err };
}
/** Pids whose working directory is in the scratch dir: the host and its children, nothing else. */
const mine = () => {
  const p = Bun.spawnSync(["/usr/sbin/lsof", "-a", "-d", "cwd", "-Fpn", "+D", project], { stderr: "ignore" });
  return p.stdout.toString().split("\n").filter(l => l.startsWith("p")).map(l => Number(l.slice(1)));
};
const command = (pid: number) => Bun.spawnSync(["/bin/ps", "-o", "command=", "-p", String(pid)]).stdout.toString();
const relayPid = () => mine().find(pid => command(pid).includes("remoteRelayChild.ts"));
async function call(email: string, body?: Record<string, unknown>, aud?: string) {
  const r = await fetch(PAGE + (body ? "/v1/factory" : "/v1/session"), { method: body ? "POST" : "GET", tls: { ca: readFileSync(cert, "utf8") },
    headers: { origin: PAGE, authorization: "Bearer " + await google(email, aud), ...(body ? { "content-type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify({ project: workspace, ...body }) } : {}) } as RequestInit);
  const json = await r.json().catch(() => null) as Record<string, any>;
  say(`${email} ${body ? body.op : "GET /v1/session"} -> ${r.status} ${JSON.stringify(json && "mode" in json ? { mode: json.mode, reason: json.reason } : json?.workspaces ? { workspaces: json.workspaces.map((w: any) => w.name) } : json?.code ? { code: json.code } : {})}`);
  return { status: r.status, json };
}

beforeAll(async () => {
  if (!READY) return;
  for (const d of [join(base, "bin"), project, remote]) mkdirSync(d, { recursive: true, mode: 0o700 });
  symlinkSync(process.execPath, join(base, "bin", "bun"));
  writeFileSync(join(base, "google.ts"), `const real = globalThis.fetch;
globalThis.fetch = Object.assign((url: unknown, init?: RequestInit) => String(url) === ${JSON.stringify(GOOGLE_JWKS)} ? Promise.resolve(Response.json(${JSON.stringify(await iss.jwks())})) : real(url as string, init), real) as typeof fetch;\n`);
  writeFileSync(join(project, "bunfig.toml"), `preload = [${JSON.stringify(join(base, "google.ts"))}]\n`);
  writeFileSync(join(remote, "connector.json"), HOSTED, { mode: 0o600 });
  const made = Bun.spawnSync(["/usr/bin/openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=localhost",
    "-addext", "subjectAltName=DNS:localhost", "-keyout", key, "-out", cert]);
  if (made.exitCode !== 0) throw new Error("no test certificate: " + made.stderr.toString());
  front = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, tls: { cert: readFileSync(cert, "utf8"), key: readFileSync(key, "utf8") },
    fetch: async (req) => {
      const u = new URL(req.url), headers = new Headers(req.headers);
      headers.delete("upgrade"); headers.delete("connection");
      return fetch(`http://127.0.0.1:${relayPort}${u.pathname}${u.search}`, { method: req.method, headers, redirect: "manual", signal: req.signal, decompress: false,
        ...(req.method === "GET" || req.method === "HEAD" ? {} : { body: await req.arrayBuffer() }) } as RequestInit).catch(() => new Response("bad gateway", { status: 502 }));
    } });
  PAGE = `https://localhost:${front.port}`;
  workspace = workspaceId(project);
  expect((await lm("agents", "start")).code).toBe(0);
});
afterAll(async () => {
  if (READY) await lm("agents", "stop");
  for (const pid of mine()) try { process.kill(pid, "SIGTERM"); } catch { /* gone */ }
  front?.stop(true);
  rmSync(base, { recursive: true, force: true });
});

run("lm remote local start: the running host brings the relay and page up, and every check through the public address passes", async () => {
  writeFileSync(join(base, "client.json"), JSON.stringify({ installed: { client_id: MAC_ID, client_secret: MAC_SECRET } }));
  const r = await lm("remote", "local", "start", "--url", PAGE, "--port", String(relayPort), "--google-client-id", CLIENT_ID, "--owner", OWNER, "--google-mac-client", join(base, "client.json"));
  expect(r.text).not.toContain(MAC_SECRET);
  // What LM.app reads before anyone signs in.
  const config = await (await fetch(PAGE + "/config.js", { tls: { ca: readFileSync(cert, "utf8") } } as RequestInit)).text();
  expect(config).toContain(`"nativeClientId":"${MAC_ID}","nativeClientSecret":"${MAC_SECRET}"`);
  expect(r.text).toContain(`http://127.0.0.1:${relayPort}   (the relay answers there)`);
  expect(r.text).toContain(`Google origin   ${PAGE}`);
  expect([r.code, r.text.match(/^ {2}ok /gm)?.length]).toEqual([0, 8]);
  // Loopback only, and only one of each process.
  const listening = Bun.spawnSync(["/usr/sbin/lsof", "-nP", "-iTCP:" + relayPort, "-sTCP:LISTEN", "-Fn"]).stdout.toString();
  expect(listening.split("\n").filter(l => l.startsWith("n"))).toEqual([`n127.0.0.1:${relayPort}`]);
  expect(mine().filter(pid => command(pid).includes("remoteConnectorChild.ts"))).toHaveLength(1);
});

run("the owner signs in with a personal account, asks, is approved on this machine, and reaches the host", async () => {
  expect(await call(OWNER)).toMatchObject({ status: 200, json: { email: OWNER, workspaces: [{ id: workspace, online: true }] } });
  expect(await call(OWNER, { op: "session" })).toMatchObject({ status: 200, json: { mode: "signed-out" } });
  expect((await call(OWNER, { op: "directory" })).status).toBe(403);
  expect((await call(OWNER, { op: "owner-request" })).status).toBe(202);
  // What the Approve button on this Mac calls.
  approveOwner({ handle: ownerState(workspace, remote).pending[0]!.handle, email: OWNER, workspace }, remote);
  expect(await call(OWNER, { op: "session" })).toMatchObject({ status: 200, json: { mode: "owner" } });
  const directory = await call(OWNER, { op: "directory" });
  expect(directory.status).toBe(200);
  expect(JSON.stringify(directory.json)).toContain("orchestrator");
});

run("a stranger is refused everywhere; an invited teammate signs in, pairs and works, within the member ops", async () => {
  for (const body of [undefined, { op: "session" }, { op: "owner-request" }, { op: "team" }]) expect([body?.op, (await call(STRANGER, body)).status]).toEqual([body?.op, 403]);
  expect((await call(MATE)).json.code).toBe("not_invited");
  const factory = (await call(OWNER, { op: "factories" })).json.factories[0].id as string;
  const invited = await call(OWNER, { op: "member-set", factory, member: "user:" + MATE, role: "user" });
  expect(invited.status).toBe(200);
  const code = String(invited.json.enrollmentToken ?? "");
  expect(code.length).toBeGreaterThan(20);
  await Bun.sleep(2_100); // an unknown account is looked up again after 2 s
  expect(await call(MATE)).toMatchObject({ status: 200, json: { email: MATE, workspaces: [{ id: workspace }] } });
  expect(await call(MATE, { op: "enroll", enrollmentToken: code })).toMatchObject({ status: 200, json: { mode: "member" } });
  expect(await call(MATE, { op: "team", factory })).toMatchObject({ status: 200, json: { viewer: { principal: "user:" + MATE, role: "user" } } });
  // The same person through LM.app's own Google client is the same member. A client that nobody named is refused, and a stranger stays one.
  expect(await call(MATE, { op: "team", factory }, MAC_ID)).toMatchObject({ status: 200, json: { viewer: { principal: "user:" + MATE, role: "user" } } });
  expect((await call(MATE, { op: "team", factory }, "1234-third.apps.googleusercontent.com")).status).toBe(401);
  expect((await call(STRANGER, { op: "team", factory }, MAC_ID)).status).toBe(403);
  // Task 317: teammates see the agents, narrowed, and can open their chats. The owner's own ops stay refused.
  const seen = await call(MATE, { op: "directory" });
  expect(seen.status).toBe(200);
  const agents = seen.json.workers as Record<string, unknown>[];
  // Everyone but the owner's own Orchestrator, whose chat nobody else opens (task 1336).
  const owners = ((await call(OWNER, { op: "directory" })).json.workers as Record<string, unknown>[]).find(w => w.name === "orchestrator")!;
  expect([agents.some(w => String(w.name).startsWith("orchestrator-")), agents.some(w => w.name === "orchestrator")]).toEqual([true, false]);
  expect(await call(MATE, { op: "detail", session: owners.agentId })).toMatchObject({ status: 403, json: { code: "owner_chat" } });
  for (const w of agents) for (const k of ["model", "effort", "permissions", "job", "waitingApproval"]) expect(w).not.toHaveProperty(k);
  expect(await call(MATE, { op: "detail", session: agents[0]!.agentId })).toMatchObject({ status: 200, json: { role: "driver", you: "user:" + MATE, approvals: [] } });
  for (const op of ["stop", "approvals", "monitors", "host-stats", "machines", "model", "new", "create"])
    expect([op, (await call(MATE, { op, session: agents[0]!.agentId, factory })).status]).toEqual([op, 403]);
  expect((await call(STRANGER)).status).toBe(403);
});

run("a killed relay comes back by itself on the same port, and the owner is still signed in", async () => {
  const before = relayPid()!;
  process.kill(before, "SIGKILL");
  for (let i = 0; i < 100 && (relayPid() === undefined || relayPid() === before || (await call(OWNER)).status !== 200); i++) await Bun.sleep(200);
  expect(relayPid()).not.toBe(before);
  expect(await call(OWNER, { op: "session" })).toMatchObject({ status: 200, json: { mode: "owner" } });
  expect((await lm("remote", "local", "status")).code).toBe(0);
});

test.skipIf(!READY || !process.env.LM_PLAYWRIGHT)("a headless browser loads the page from the relay's own origin and the owner's app opens under its CSP", async () => {
  const { chromium } = await import(process.env.LM_PLAYWRIGHT!) as { chromium: { launch(o: object): Promise<any> } };
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  try {
    const page = await (await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 390, height: 844 } })).newPage();
    const problems: string[] = [], calls: string[] = [];
    page.on("console", (m: any) => { if (m.type() === "error") problems.push(m.text()); });
    page.on("pageerror", (e: Error) => problems.push(e.message));
    page.on("response", (r: any) => { const u = new URL(r.url()); if (u.pathname.startsWith("/v1/")) calls.push(`${r.request().method()} ${u.pathname} ${r.status()}${r.ok() ? "" : ` (op ${r.request().postDataJSON()?.op})`}`); });
    // Google's script, faked: its button signs the owner in.
    await page.route("https://accounts.google.com/gsi/client", async (r: any) => r.fulfill({ contentType: "text/javascript", body: `let cb; window.gsiOptions = null;
      window.google = { accounts: { id: { initialize(o) { cb = o.callback; window.gsiOptions = { client_id: o.client_id, hd: o.hd }; }, prompt() {}, disableAutoSelect() {},
        renderButton(el) { const b = document.createElement("button"); b.textContent = "Fixture Google"; b.onclick = () => cb({ credential: ${JSON.stringify(await google(OWNER))} }); el.append(b); } } } };` }));
    await page.goto(PAGE + "/");
    await page.getByText("Sign in with your Google account.").waitFor({ timeout: 10_000 });
    expect(await page.evaluate("window.gsiOptions")).toEqual({ client_id: CLIENT_ID });
    if (process.env.LM_SHOTS) await page.screenshot({ path: join(process.env.LM_SHOTS, "sign-in.png") });
    await page.getByText("Fixture Google").click();
    await page.getByText("orchestrator", { exact: false }).first().waitFor({ timeout: 20_000 });
    if (process.env.LM_SHOTS) await page.screenshot({ path: join(process.env.LM_SHOTS, "owner.png") });
    say("browser: " + [...new Set(calls)].join(", "));
    expect(calls).toContain("GET /v1/session 200");
    expect(calls).toContain("POST /v1/factory 200");
    expect(calls.filter((c) => !c.endsWith(" 200"))).toEqual([]);
    expect(problems).toEqual([]);
  } finally { await browser.close(); }
});

run("lm remote local stop: both processes end, the port is free, and the earlier settings are back byte for byte", async () => {
  expect((await lm("remote", "local", "stop")).code).toBe(0);
  expect(readFileSync(join(remote, "connector.json"), "utf8")).toBe(HOSTED);
  for (let i = 0; i < 60 && (relayPid() !== undefined || existsSync(join(remote, "connector.lock"))); i++) await Bun.sleep(200);
  expect(mine().filter(pid => /remote(?:Relay|Connector)Child/.test(command(pid)))).toEqual([]);
  expect(existsSync(join(remote, "connector.lock"))).toBe(false);
  expect(await fetch(`http://127.0.0.1:${relayPort}/healthz`).then(() => "up", () => "down")).toBe("down");
  const status = await lm("remote", "local", "status");
  expect(status.code).toBe(0);
  expect(status.text).toContain("off. The relay on this machine is off.");
});

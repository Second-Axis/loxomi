// #2687: LM restarted a healthy remote connector about 90 s after the website stopped watching a chat.
// The connector child reported EVERY WebSocket close as relay.closed, including the owner path's sockets
// to lm's own events route. LM's watchdog then waited 90 s for a relay.open that never came (the relay
// link was fine) and SIGTERMed the child: a new pid, "connected" again, and every in-flight request dropped.
//
// (a) The reporter itself: only a socket to the exact relay URL reports, with today's line.
// (a') The real child entry, as LM spawns it: the relay URL is known before the reporter is installed.
// (b) Real Relay (loopback) + real Connector + real owner path (ownerDispatch → apps/factory-ui bridge →
//     lm events socket) + the child's reporter + LM's real RemoteConnector supervisor. Only the process
//     boundary is replaced: spawn hands the supervisor's onLine to this process, and the connector's log
//     lines and the reporter's lines are fed to it exactly as the child's stdout lines would be. (A real
//     child can't use a ws:// loopback relay: the child reads connector.json without insecureLoopback and
//     connector-main has no allowInsecureRelay.) Timers are real; the 90 s grace is shortened.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Server, ServerWebSocket } from "bun";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RECONNECT_GRACE_MS, RemoteConnector, type ConnectorChild } from "../src/remoteConnector";
import { reportRelayCloses } from "../src/remoteConnectorSocket";
import { relayConfig } from "../../remote/src/config";
import { writeConnectorConfig } from "../../remote/src/connectorConfig";
import { Connector } from "../../remote/src/connector";
import { googleVerifier } from "../../remote/src/google";
import { approveOwner, ownerState, requestOwner } from "../../remote/src/owner";
import { ownerDispatch } from "../../remote/src/ownerBridge";
import { Relay } from "../../remote/src/relay";
import { CLIENT_ID, DOMAIN, issuer } from "../../remote/test/fixtures";

const NativeWebSocket = globalThis.WebSocket; // captured before anything wraps it
const ORIGIN = "https://factory.corp.example.com", W1 = "e".repeat(64), SID = "s-1", OWNER = "owner@" + DOMAIN;
const SECRET = "connector-secret-0123456789abcdef-2687";
const OWNER_TOKEN = "sah_owner_token_for_tests_only_0123456789";
const GRACE = 2_000; // stands in for RECONNECT_GRACE_MS (90 s)
const dirs: string[] = [];
const scratch = (p: string) => { const d = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", p)); dirs.push(d); return d; };
const until = async (ok: () => boolean, ms = 5_000) => { for (let t = 0; t < ms && !ok(); t += 20) await Bun.sleep(20); return ok(); };
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

describe("(a) reportRelayCloses", () => {
  let server: Server<undefined>;
  beforeAll(() => {
    server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req, s) => (s.upgrade(req) ? undefined : new Response("no", { status: 400 })),
      websocket: { message() {} } });
  });
  afterAll(() => server.stop(true));

  /** Opens a socket through the (possibly wrapped) class, closes it from the client and resolves with the native close code. */
  const openClose = (Ws: typeof WebSocket, url: string) => new Promise<number>((done, fail) => {
    const ws = new Ws(url);
    ws.addEventListener("open", () => ws.close());
    ws.addEventListener("close", (ev) => done((ev as CloseEvent).code));
    ws.addEventListener("error", () => fail(new Error("socket error")));
  });

  test("a non-relay socket close prints nothing (also a URL that only starts like the relay's); a relay socket close prints today's line", async () => {
    const relayUrl = "ws://127.0.0.1:" + server.port + "/v1/connect";
    const target = { WebSocket: NativeWebSocket };
    const out: string[] = [];
    const undo = reportRelayCloses(relayUrl, (line) => out.push(line), target);
    try {
      await openClose(target.WebSocket, "ws://127.0.0.1:" + server.port + "/session/" + SID + "/events");
      await openClose(target.WebSocket, relayUrl + "/more");
      await openClose(target.WebSocket, relayUrl + "?x=1");
      await Bun.sleep(50);
      expect(out).toEqual([]);
      const code = await openClose(target.WebSocket, relayUrl);
      await until(() => out.length > 0, 1_000);
      expect(out.length).toBe(1);
      const line = JSON.parse(out[0]!) as Record<string, unknown>;
      // Today's line: {ts, event:"relay.closed", code}, keys in that order.
      expect(Object.keys(line)).toEqual(["ts", "event", "code"]);
      expect([line.event, line.code, Number.isNaN(Date.parse(String(line.ts)))]).toEqual(["relay.closed", code, false]);
    } finally { undo(); }
    expect(target.WebSocket).toBe(NativeWebSocket);
  });

  test("an empty or invalid relay URL reports nothing", async () => {
    for (const url of ["", "not a url"]) {
      const target = { WebSocket: NativeWebSocket };
      const out: string[] = [];
      const undo = reportRelayCloses(url, (line) => out.push(line), target);
      await openClose(target.WebSocket, "ws://127.0.0.1:" + server.port + "/v1/connect");
      undo();
      await Bun.sleep(30);
      expect(out).toEqual([]);
    }
  });
});

describe("(a') the real child entry, as LM spawns it", () => {
  test("the relay URL from connector.json is in place before the reporter: a refused relay socket prints today's line; the child exits by itself", async () => {
    const dir = scratch("se2687-child-");
    // wss to a closed loopback port: refused at once, no TLS, no Google call (the verifier fetches keys only on a token).
    writeConnectorConfig({ version: 1, enabled: true, relayUrl: "wss://127.0.0.1:1/v1/connect", connectorId: "home", workspaces: [W1],
      googleClientId: CLIENT_ID, workspaceDomain: DOMAIN }, dir);
    writeFileSync(join(dir, "connector.secret"), SECRET, { mode: 0o600 });
    const entry = join(import.meta.dir, "..", "src", "remoteConnectorChild.ts");
    const child = Bun.spawn([process.execPath, entry, dir], { env: { ...process.env }, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    const exited = await Promise.race([child.exited, Bun.sleep(15_000).then(() => null)]);
    if (exited === null) { child.stdin.end(); await child.exited; } // stdin EOF ends the child (no signal)
    const out = (await new Response(child.stdout).text()).split("\n").filter(Boolean);
    const err = await new Response(child.stderr).text();
    expect(child.exitCode).not.toBeNull(); // nothing left running
    expect([exited, err.includes("refusing to start")]).toEqual([1, true]);
    const closed = out.map((l) => { try { return JSON.parse(l) as Record<string, unknown>; } catch { return {}; } }).filter((l) => l.event === "relay.closed");
    expect(closed.length).toBe(1);
    expect(Object.keys(closed[0]!)).toEqual(["ts", "event", "code"]);
  }, 30_000);
});

describe("(b) LM keeps a healthy connector when the website stops watching a chat", () => {
  let iss: Awaited<ReturnType<typeof issuer>>;
  let lm: Server<undefined>;
  let lmOpen = 0;
  let relay: Relay, relayPort = 0;
  let connector: Connector;
  let supervisor: RemoteConnector;
  let restore: () => void = () => {};
  const lines: string[] = [];
  const kills: string[] = [];
  let feed: (line: string) => void = () => {};
  let spawned = 0;
  const timers = new Set<ReturnType<typeof setTimeout>>();

  const startRelay = (port: number) => new Relay({
    config: relayConfig({ REMOTE_WORKSPACE_DOMAIN: DOMAIN, REMOTE_GOOGLE_CLIENT_ID: CLIENT_ID, REMOTE_ALLOWED_ORIGIN: ORIGIN, PORT: String(port),
      REMOTE_CONNECTORS: JSON.stringify([{ id: "home", secretSha256: createHash("sha256").update(SECRET).digest("hex"), workspaces: [{ id: W1, name: "Loxomi" }] }]) }),
    verify: googleVerifier({ clientId: CLIENT_ID, domain: DOMAIN, fetchJwks: iss.jwks }), log: () => {}, rateLimit: 10_000,
  }).start();
  const emit = (line: string) => { lines.push(line); feed(line); };

  beforeAll(async () => {
    iss = await issuer();
    // The fake lm host: the session the owner path reads and its events socket.
    lm = Bun.serve({ hostname: "127.0.0.1", port: 0,
      fetch(req, s) {
        if (req.headers.get("authorization") !== "Bearer " + OWNER_TOKEN) return Response.json({ error: "no" }, { status: 401 });
        const path = new URL(req.url).pathname;
        if (path === "/session/" + SID + "/events") return s.upgrade(req) ? undefined : new Response("x", { status: 400 });
        if (path === "/sessions") return Response.json({ sessions: [{ id: SID, title: "Existing chat", role: "owner", token: OWNER_TOKEN }] });
        if (path === "/agents") return Response.json([]);
        if (path === "/session/" + SID) return Response.json({ sessionId: SID, role: "owner", streams: [] });
        return Response.json({ error: "not found" }, { status: 404 });
      },
      websocket: { open: (ws: ServerWebSocket<undefined>) => { lmOpen++; ws.send(JSON.stringify({ type: "live" })); }, message() {}, close: () => { lmOpen--; } } });
    relay = startRelay(0);
    relayPort = Number(new URL(relay.url).port);
    const relayUrl = "ws://127.0.0.1:" + relayPort + "/v1/connect";

    // The child's reporter, installed as remoteConnectorChild.ts installs it: on the global, before any socket exists.
    restore = reportRelayCloses(relayUrl, emit);

    // The owner binding, approved locally.
    const ownerDir = scratch("se2687-owner-");
    const who = await googleVerifier({ clientId: CLIENT_ID, domain: DOMAIN, fetchJwks: iss.jwks })(await iss.token(OWNER));
    requestOwner(who, W1, ownerDir);
    approveOwner({ handle: ownerState(W1, ownerDir).pending[0]!.handle, email: OWNER, workspace: W1 }, ownerDir);

    // LM's supervisor; spawn hands its line reader to the in-process connector.
    const dir = scratch("se2687-remote-");
    writeConnectorConfig({ version: 1, enabled: true, relayUrl, connectorId: "home", workspaces: [W1], googleClientId: CLIENT_ID, workspaceDomain: DOMAIN },
      dir, { insecureLoopback: true });
    writeFileSync(join(dir, "connector.secret"), SECRET, { mode: 0o600 });
    supervisor = new RemoteConnector({
      dir, insecureLoopback: true, statusFile: false, pid: 2687, alive: () => false, pollMs: 3_600_000, log: () => {},
      setTimer: (fn, ms) => { const t = setTimeout(() => { timers.delete(t); fn(); }, ms === RECONNECT_GRACE_MS ? GRACE : ms); timers.add(t); return t; },
      clearTimer: (t) => { clearTimeout(t as ReturnType<typeof setTimeout>); timers.delete(t as ReturnType<typeof setTimeout>); },
      spawn: (_cmd, _env, onLine): ConnectorChild => {
        feed = onLine;
        let exit: (code: number) => void = () => {};
        const exited = new Promise<number>((r) => { exit = r; });
        return { pid: 40_000 + ++spawned, exited, kill: (signal) => { kills.push(String(signal)); exit(143); } };
      },
    });
    supervisor.start();
    connector = new Connector({
      relayUrl, connectorId: "home", secret: SECRET, workspaces: [W1], allowInsecureRelay: true, retryMs: 50,
      verify: googleVerifier({ clientId: CLIENT_ID, domain: DOMAIN, fetchJwks: iss.jwks }), baseFor: async () => "http://127.0.0.1:" + lm.port,
      owner: ownerDispatch({ lookup: async () => ({ base: "http://127.0.0.1:" + lm.port, token: OWNER_TOKEN }) }), ownerDir,
      // makeLog's line shape: {ts, event, ...detail}
      log: (event, detail = {}) => emit(JSON.stringify({ ts: new Date().toISOString(), event, ...detail })),
    });
    await connector.start();
    await until(() => supervisor.status().state === "connected");
  });

  afterAll(async () => {
    connector?.stop();
    await supervisor?.stop();
    for (const t of timers) clearTimeout(t);
    restore();
    relay?.stop();
    lm?.stop(true);
  });

  /** The website watches the existing chat through the relay until "live", then stops watching it (a chat switch). */
  async function watchThenStop() {
    const ctl = new AbortController();
    const res = await fetch(relay.url + "/v1/factory", { method: "POST", signal: ctl.signal,
      headers: { origin: ORIGIN, authorization: "Bearer " + await iss.token(OWNER), "content-type": "application/json" },
      body: JSON.stringify({ op: "events", project: W1, session: SID }) });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    let text = "";
    while (!text.includes('"live"')) { const { value, done } = await reader.read(); if (done) break; text += new TextDecoder().decode(value); }
    expect([text.includes('"live"'), lmOpen]).toEqual([true, 1]);
    ctl.abort();
    await reader.cancel().catch(() => {});
    expect(await until(() => lmOpen === 0)).toBe(true); // the owner path closed its socket to lm
  }
  const closedLines = () => lines.filter((l) => l.includes('"relay.closed"'));

  test("owner event streams opened and closed through the real owner path: no relay.closed, no watchdog kill, same child pid after the grace", async () => {
    expect(supervisor.status().state).toBe("connected");
    const pid = supervisor.status().pid;
    await watchThenStop();
    await watchThenStop();
    await Bun.sleep(GRACE + 700);
    expect([closedLines(), supervisor.status().state, supervisor.status().pid, kills, spawned]).toEqual([[], "connected", pid, [], 1]);
  }, 20_000);

  test("a real relay drop is still reported; the connector reconnects within the grace and LM keeps the child", async () => {
    const pid = supervisor.status().pid;
    relay.stop();
    expect(await until(() => supervisor.status().state === "restarting")).toBe(true);
    // Reported twice, as today: the child's reporter ({ts, event, code}) and the connector's own log (with connector).
    expect(closedLines().some((l) => !l.includes('"connector"'))).toBe(true);
    expect(closedLines().some((l) => l.includes('"connector"'))).toBe(true);
    relay = startRelay(relayPort);
    expect(await until(() => supervisor.status().state === "connected")).toBe(true);
    await Bun.sleep(GRACE + 300);
    expect([supervisor.status().state, supervisor.status().pid, kills, spawned]).toEqual(["connected", pid, [], 1]);
  }, 20_000);

  test("a relay that stays down past the grace still gets the watchdog's SIGTERM, as today", async () => {
    relay.stop();
    expect(await until(() => supervisor.status().state === "restarting")).toBe(true);
    expect(await until(() => kills.length > 0, GRACE + 2_000)).toBe(true);
    expect(kills).toEqual(["SIGTERM"]);
    connector.stop(); // the real child would be gone now
  }, 20_000);
});

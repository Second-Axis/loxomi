// #1770 relay release, over real sockets on 127.0.0.1: the owner op gate, the
// 28 MiB body cap carried to a Bun WebSocket client, and NDJSON streams that
// outlive Bun's HTTP idle timeout. The connector here is a raw socket, so the
// test sees exactly which frames the relay forwards. Google keys are fakes.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { relayConfig } from "../src/config";
import { googleVerifier } from "../src/google";
import { CONNECT_OPS, OWNER_OPS, PUBLIC_OPS, ownerOp, relayOp, remoteOp } from "../src/policy";
import { Relay } from "../src/relay";
import { MAX_BODY, MAX_FRAME, type ToConnector, type ToRelay } from "../src/wire";
import { CLIENT_ID, DOMAIN, issuer } from "./fixtures";

const ORIGIN = "https://factory.corp.example.com";
const SECRET = "connector-secret-0123456789abcdef-REL";
const W1 = "d".repeat(64);
const OWNER = "owner@" + DOMAIN;

let relay: Relay, iss: Awaited<ReturnType<typeof issuer>>, sock: WebSocket;
// What the fake connector does with each request; default answers JSON at once.
let answer: (f: Extract<ToConnector, { t: "req" }>, send: (f: ToRelay) => void) => void;
const seen: Extract<ToConnector, { t: "req" }>[] = [];

beforeAll(async () => {
  iss = await issuer();
  const config = relayConfig({
    REMOTE_WORKSPACE_DOMAIN: DOMAIN, REMOTE_GOOGLE_CLIENT_ID: CLIENT_ID, REMOTE_ALLOWED_ORIGIN: ORIGIN, PORT: "0",
    REMOTE_CONNECTORS: JSON.stringify([
      { id: "home", secretSha256: createHash("sha256").update(SECRET).digest("hex"), workspaces: [{ id: W1, name: "Loxomi" }] },
    ]),
  });
  // A 1 s HTTP idle timeout makes "quiet longer than the idle timeout" take seconds, not 15.
  relay = new Relay({ config, verify: googleVerifier({ clientId: CLIENT_ID, domain: DOMAIN, fetchJwks: iss.jwks }),
    httpIdleTimeoutSec: 1, rateLimit: 10_000 }).start();
  sock = new WebSocket(relay.url.replace("http:", "ws:") + "/v1/connect",
    { headers: { authorization: "Bearer " + SECRET, "x-connector-id": "home" } } as unknown as string[]);
  await new Promise<void>((ok, bad) => { sock.onopen = () => ok(); sock.onclose = () => bad(new Error("relay refused")); });
  sock.onmessage = ev => {
    const f = JSON.parse(String(ev.data)) as ToConnector;
    if (f.t !== "req") return;
    seen.push(f);
    answer(f, out => sock.send(JSON.stringify(out)));
  };
});
afterAll(() => { sock?.close(); relay?.stop(); });

const json = (f: Extract<ToConnector, { t: "req" }>, send: (f: ToRelay) => void, body: unknown = { ok: true }) => {
  send({ t: "head", id: f.id, status: 200, kind: "json" });
  send({ t: "data", id: f.id, chunk: JSON.stringify(body) });
  send({ t: "end", id: f.id });
};

async function post(text: string, email = OWNER) {
  return fetch(relay.url + "/v1/factory", {
    method: "POST",
    headers: { origin: ORIGIN, authorization: "Bearer " + await iss.token(email), "content-type": "application/json" },
    body: text,
  });
}

describe("relay owner op gate", () => {
  test("every owner op reaches the connector, with the body unchanged", async () => {
    answer = (f, send) => json(f, send);
    for (const op of [...PUBLIC_OPS, ...OWNER_OPS].filter(op => !CONNECT_OPS.has(op))) {  // those: mcp.e2e.test.ts
      seen.length = 0;
      const r = await post(JSON.stringify({ op, project: W1, session: "s_1" }));
      expect([op, r.status]).toEqual([op, 200]);
      expect(seen.map(f => f.body.op)).toEqual([op]);
    }
  });

  test("local-only and unknown ops never leave the relay", async () => {
    answer = (f, send) => json(f, send);
    seen.length = 0;
    for (const op of ["remote-owner", "remote-owner-approve", "remote-owner-revoke", "remote-connector", "remote-connector-set", "projects", "sign-in", "sign-out", "web", "anything", 7, null]) {
      const r = await post(JSON.stringify({ op, project: W1 }));
      expect([op, r.status]).toEqual([op, 403]);
    }
    expect(seen).toEqual([]);
  });

  test("the policy keeps member ops, owner ops and local-only ops apart", () => {
    // A paired teammate may chat, answer an approval that waits on them, keep their own MCP servers (task 317) share their own accounts (task 455) and bring agents (task 981); the host decides what each may do.
    for (const op of ["send", "resolve", "mcp-list", "mcp-add", "mcp-remove", "account-share", "account-uses", "bring-agents"]) expect([remoteOp(op), relayOp(op)]).toEqual([true, true]);
    for (const op of ["stop", "steer", "model", "effort", "session-effort", "effort-choice", "approvals", "approval-decide",
      "new", "create", "configure", "branch", "merge", "monitors", "host-stats", "machines"]) expect(remoteOp(op)).toBe(false);
    expect(ownerOp("send")).toBe(true);
    expect(relayOp("enroll")).toBe(true); // existing member enrollment still passes the relay
    expect(relayOp("owner-request")).toBe(true); // explicit request (#1770 r42)
    expect(ownerOp("session")).toBe(false); // session is public, answered by the connector
    for (const op of ["remote-owner", "remote-owner-approve", "remote-connector-set", "projects", "sign-in", "sign-out"]) {
      expect(relayOp(op)).toBe(false);
      expect(OWNER_OPS.has(op) || PUBLIC_OPS.has(op) || remoteOp(op)).toBe(false);
    }
  });

  test("a body still needs a configured workspace", async () => {
    answer = (f, send) => json(f, send);
    seen.length = 0;
    expect((await post(JSON.stringify({ op: "session" }))).status).toBe(404);
    expect((await post(JSON.stringify({ op: "session", project: "e".repeat(64) }))).status).toBe(404);
    expect(seen).toEqual([]);
  });
});

describe("relay body cap", () => {
  test("a send at the image limit (4 × 5 MiB, base64) reaches the connector intact", async () => {
    answer = (f, send) => json(f, send, { bytes: JSON.stringify(f.body).length });
    seen.length = 0;
    const image = "A".repeat(Math.ceil(5 * 1024 * 1024 / 3) * 4);
    const body = { op: "send", project: W1, session: "s_1", text: "hi", requestKey: "k_1",
      images: [0, 1, 2, 3].map(() => ({ mediaType: "image/png", data: image })) };
    const text = JSON.stringify(body);
    expect(text.length).toBeLessThan(MAX_BODY);
    const r = await post(text);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ bytes: text.length });
    expect(seen[0]!.body).toEqual(body);
  }, 30_000);

  test("a body over the cap is refused with 413 and never forwarded", async () => {
    answer = (f, send) => json(f, send);
    seen.length = 0;
    const text = JSON.stringify({ op: "send", project: W1, session: "s_1", text: "x".repeat(MAX_BODY) });
    const r = await post(text);
    expect(r.status).toBe(413);
    expect(await r.json()).toEqual({ code: "too_large", error: "This is over the 28 MB remote limit." });
    expect(seen).toEqual([]);
  }, 30_000);

  test("the cap stays inside one frame", () => {
    expect(MAX_BODY + 64 * 1024).toBeLessThan(MAX_FRAME);
  });
});

describe("relay NDJSON streams", () => {
  test("a stream quiet for longer than the HTTP idle timeout stays open", async () => {
    answer = (f, send) => {
      send({ t: "head", id: f.id, status: 200, kind: "ndjson" });
      send({ t: "data", id: f.id, chunk: '{"kind":"live"}\n' });
      // 7 s of silence against a 1 s idle timeout (Bun checks idle sockets on a
      // ~4 s tick, and without the exemption cuts this stream at about 4 s).
      setTimeout(() => {
        send({ t: "data", id: f.id, chunk: '{"type":"ping"}\n' });
        send({ t: "end", id: f.id });
      }, 7000);
    };
    const r = await post(JSON.stringify({ op: "events", project: W1, session: "s_1", after: "e_1" }));
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("application/x-ndjson");
    expect(await r.text()).toBe('{"kind":"live"}\n{"type":"ping"}\n');
  }, 20_000);

  test("JSON answers keep Bun's idle timeout", async () => {
    answer = (f, send) => json(f, send);
    const r = await post(JSON.stringify({ op: "detail", project: W1, session: "s_1" }));
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("application/json");
  });

  test("a browser that goes away cancels the stream at the connector", async () => {
    let cancelled = false;
    const prior = sock.onmessage;
    sock.onmessage = ev => {
      const f = JSON.parse(String(ev.data)) as ToConnector;
      if (f.t === "cancel") cancelled = true;
      prior?.call(sock, ev);
    };
    answer = (f, send) => {
      send({ t: "head", id: f.id, status: 200, kind: "ndjson" });
      send({ t: "data", id: f.id, chunk: '{"kind":"live"}\n' });
    };
    const ctl = new AbortController();
    const r = await fetch(relay.url + "/v1/factory", {
      method: "POST", signal: ctl.signal,
      headers: { origin: ORIGIN, authorization: "Bearer " + await iss.token(OWNER), "content-type": "application/json" },
      body: JSON.stringify({ op: "events", project: W1, session: "s_1" }),
    });
    const reader = r.body!.getReader();
    await reader.read();
    ctl.abort();
    for (let i = 0; i < 50 && !cancelled; i++) await Bun.sleep(20);
    sock.onmessage = prior;
    expect(cancelled).toBe(true);
  });
});

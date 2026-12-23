// Phase 1: verified joins. With an IdentityVerifier configured the server
// derives who joins from the identity token, never from the typed name — and
// in every mode a join can no longer resolve to the session owner. Legacy
// (no-verifier) behavior is pinned unchanged.
import { afterEach, describe, expect, test } from "bun:test";
import {
  AgentLoop,
  CapabilityBroker,
  coreTools,
  FakeProvider,
  Ledger,
  LocalWorkspace,
  WorkspaceManager,
  type IdentityVerifier,
  type Principal,
} from "@secondaxis/core";
import { IdentityRegistry } from "@secondaxis/gateway";
import { HarnessServer } from "../src/server";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const aakash: Principal = { kind: "user", id: "aakash", name: "aakash" };

let servers: HarnessServer[] = [];
afterEach(() => {
  for (const s of servers) s.stop();
  servers = [];
});

async function makeRig(identity?: IdentityVerifier): Promise<{ server: HarnessServer; url: string; ledger: Ledger }> {
  let t = 1_700_000_000_000;
  const provider = new FakeProvider([FakeProvider.text("ok")]);
  const broker = new CapabilityBroker({ now: () => t++ });
  let serverRef: HarnessServer | null = null;
  const ledger = new Ledger(":memory:", { now: () => t++, onAppend: (e) => serverRef?.broadcast(e) });
  const dir = await mkdtemp(join(tmpdir(), "sax-idsrv-"));
  const server = new HarnessServer({
    owner: aakash,
    ledger,
    broker,
    ...(identity !== undefined ? { identity } : {}),
    makeLoop: (sessionId, l, b, awaitApproval) =>
      new AgentLoop({
        ledger: l,
        provider,
        tools: coreTools(),
        broker: b,
        workspaces: new WorkspaceManager("lazy", async () => new LocalWorkspace(dir)),
        sessionId,
        agent: { kind: "agent", id: "main" },
        onApprovalNeeded: awaitApproval,
      }),
  });
  serverRef = server;
  const { url } = server.start();
  servers.push(server);
  return { server, url, ledger };
}

async function createSessionAndInvite(server: HarnessServer, url: string): Promise<{ sessionId: string; joinUrl: string }> {
  const res = await fetch(`${url}/session`, {
    method: "POST",
    headers: { authorization: `Bearer ${server.ownerToken}`, "content-type": "application/json" },
    body: "{}",
  });
  const { sessionId } = (await res.json()) as { sessionId: string };
  const joinToken = server.mintInvite(sessionId, "driver");
  return { sessionId, joinUrl: `${url}/join/${joinToken}` };
}

const joinWith = (joinUrl: string, body: unknown) =>
  fetch(joinUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

describe("verified joins (identity configured)", () => {
  test("a valid identity token joins as the verified principal — the typed name is ignored", async () => {
    const registry = new IdentityRegistry({ org: "acme" });
    const kabir = registry.addUser("kabir", { name: "Kabir" });
    const { server, url, ledger } = await makeRig(registry);
    const { sessionId, joinUrl } = await createSessionAndInvite(server, url);

    // kabir presents his token but TYPES the owner's name — identity wins.
    const res = await joinWith(joinUrl, { name: "aakash", identityToken: kabir.token });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { principal: Principal; role: string; token: string };
    expect(body.principal).toEqual({ kind: "user", id: "kabir", name: "Kabir" });
    expect(body.role).toBe("driver");

    // The creator writes a presence record too (resume replays from these);
    // kabir's is the one this join minted.
    const joined = ledger.events(sessionId).find((e) => e.kind === "presence.joined" && e.author.id === "kabir");
    expect(joined?.author).toEqual({ kind: "user", id: "kabir", name: "Kabir" });

    // The minted bearer authenticates as kabir, not as the typed name.
    const sessions = await fetch(`${url}/sessions`, { headers: { authorization: `Bearer ${body.token}` } });
    const mine = (await sessions.json()) as { sessions: Array<{ sessionId: string; role: string }> };
    expect(mine.sessions.map((s) => s.sessionId)).toContain(sessionId);
    expect(mine.sessions.find((s) => s.sessionId === sessionId)?.role).toBe("driver");
  });

  test("joining without an identity token is a 401", async () => {
    const registry = new IdentityRegistry({ org: "acme" });
    const { server, url } = await makeRig(registry);
    const { joinUrl } = await createSessionAndInvite(server, url);
    const res = await joinWith(joinUrl, { name: "kabir" });
    expect(res.status).toBe(401);
    expect(((await res.json()) as { error: string }).error).toContain("identityToken required");
  });

  test("a bad or revoked identity token is a 401", async () => {
    const registry = new IdentityRegistry({ org: "acme" });
    const kabir = registry.addUser("kabir");
    const { server, url } = await makeRig(registry);
    const { joinUrl } = await createSessionAndInvite(server, url);

    expect((await joinWith(joinUrl, { name: "kabir", identityToken: "sau_forged" })).status).toBe(401);

    registry.revoke("kabir");
    expect((await joinWith(joinUrl, { name: "kabir", identityToken: kabir.token })).status).toBe(401);
  });

  test("a token resolving to the session owner cannot join via an invite", async () => {
    const registry = new IdentityRegistry({ org: "acme" });
    const ownerToken = registry.addUser("aakash", { name: "aakash", role: "admin" });
    const { server, url } = await makeRig(registry);
    const { joinUrl } = await createSessionAndInvite(server, url);
    const res = await joinWith(joinUrl, { name: "aakash", identityToken: ownerToken.token });
    expect(res.status).toBe(403);
  });

  test("async verifiers work: an HTTP-backed verify is awaited", async () => {
    const registry = new IdentityRegistry({ org: "acme" });
    const kabir = registry.addUser("kabir");
    const asyncVerifier: IdentityVerifier = {
      verify: async (token) => registry.verify(token),
    };
    const { server, url } = await makeRig(asyncVerifier);
    const { joinUrl } = await createSessionAndInvite(server, url);
    const res = await joinWith(joinUrl, { name: "whoever", identityToken: kabir.token });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { principal: Principal }).principal.id).toBe("kabir");
  });
});

describe("legacy joins (no verifier) — fundamentals intact, escalation closed", () => {
  test("a typed name still joins exactly as before", async () => {
    const { server, url, ledger } = await makeRig();
    const { sessionId, joinUrl } = await createSessionAndInvite(server, url);
    const res = await joinWith(joinUrl, { name: "bob" });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { role: string; sessionId: string };
    expect(body.role).toBe("driver");
    expect(body.sessionId).toBe(sessionId);
    expect(ledger.events(sessionId).some((e) => e.kind === "presence.joined" && e.author.id === "bob")).toBe(true);
  });

  test("REGRESSION: typing the owner's name no longer grants the owner's membership", async () => {
    const { server, url } = await makeRig();
    const { joinUrl } = await createSessionAndInvite(server, url);
    // Before the fix this minted a bearer bound to user:aakash with role
    // owner — full control of every session the host owns. Now: refused.
    const res = await joinWith(joinUrl, { name: "aakash" });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toContain("owner");
  });

  test("a returning member keeps their original role rather than re-minting membership", async () => {
    const { server, url } = await makeRig();
    const { sessionId, joinUrl } = await createSessionAndInvite(server, url);
    expect((await joinWith(joinUrl, { name: "bob" })).status).toBe(200);

    const viewerInvite = server.mintInvite(sessionId, "viewer");
    const again = await joinWith(`${url}/join/${viewerInvite}`, { name: "bob" });
    expect(again.status).toBe(200);
    // Membership was already driver; the viewer invite does not overwrite it.
    const body = (await again.json()) as { token: string };
    const sessions = await fetch(`${url}/sessions`, { headers: { authorization: `Bearer ${body.token}` } });
    const mine = (await sessions.json()) as { sessions: Array<{ sessionId: string; role: string }> };
    expect(mine.sessions.find((s) => s.sessionId === sessionId)?.role).toBe("driver");
  });
});

// Phase 5: a restarted org server forgets nothing. Membership replays from
// the ledger's presence.joined records — the creator writes one now too — so
// sessions come back with the same members, roles, and a working loop.
import { afterEach, describe, expect, test } from "bun:test";
import {
  AgentLoop,
  CapabilityBroker,
  coreTools,
  FakeProvider,
  Ledger,
  LocalWorkspace,
  WorkspaceManager,
  type Principal,
} from "@secondaxis/core";
import { IdentityRegistry } from "@secondaxis/gateway";
import { HarnessServer } from "../src/server";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

let servers: HarnessServer[] = [];
afterEach(() => {
  for (const s of servers) s.stop();
  servers = [];
});

function makeServer(ledgerPath: string, registry: IdentityRegistry, added: string[]): { server: HarnessServer; url: string } {
  let t = 1_700_000_000_000;
  const provider = new FakeProvider([FakeProvider.text("ok")]);
  const broker = new CapabilityBroker({ now: () => t++ });
  const ledger = new Ledger(ledgerPath, { now: () => t++ });
  const server = new HarnessServer({
    owner: { kind: "user", id: "operator" },
    ledger,
    broker,
    identity: registry,
    onMemberAdded: (_sid, principal, role) => added.push(`${principal.id}:${role}`),
    makeLoop: (sessionId, l, b, awaitApproval) =>
      new AgentLoop({
        ledger: l,
        provider,
        tools: coreTools(),
        broker: b,
        workspaces: new WorkspaceManager("lazy", async () => new LocalWorkspace("/tmp")),
        sessionId,
        agent: { kind: "agent", id: "main" },
        onApprovalNeeded: awaitApproval,
      }),
  });
  servers.push(server);
  const { url } = server.start();
  return { server, url };
}

const post = (url: string, path: string, bearer: string | null, body?: unknown) =>
  fetch(`${url}${path}`, {
    method: "POST",
    headers: {
      ...(bearer !== null ? { authorization: `Bearer ${bearer}` } : {}),
      "content-type": "application/json",
    },
    body: body === undefined ? "{}" : JSON.stringify(body),
  });

describe("resumeSessions", () => {
  test("sessions, members, and roles come back after a restart; messaging still works", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sax-resume-"));
    const ledgerPath = join(dir, "sessions.db");
    const registry = new IdentityRegistry({ org: "acme" });
    const kabir = registry.addUser("kabir");
    const aakash = registry.addUser("aakash");

    // Life before the restart: kabir creates, aakash joins as driver.
    const first = makeServer(ledgerPath, registry, []);
    const kAuth = (await (await post(first.url, "/auth", null, { identityToken: kabir.token })).json()) as { token: string };
    const { sessionId } = (await (await post(first.url, "/session", kAuth.token)).json()) as { sessionId: string };
    const invite = (await (await post(first.url, `/session/${sessionId}/invite`, kAuth.token, {})).json()) as { token: string };
    await post(first.url, `/join/${invite.token}`, null, { identityToken: aakash.token });
    first.server.stop();
    servers = servers.filter((s) => s !== first.server);

    // Restart on the same ledger.
    const added: string[] = [];
    const second = makeServer(ledgerPath, registry, added);
    expect(second.server.resumeSessions()).toBe(1);
    // The member hook re-fired for both, with their minted roles — the org
    // wiring reloads contracts and mounts from exactly this.
    expect(added.sort()).toEqual(["aakash:driver", "kabir:owner"]);

    // Both principals still reach the session with fresh bearers.
    const kAuth2 = (await (await post(second.url, "/auth", null, { identityToken: kabir.token })).json()) as { token: string };
    const aAuth2 = (await (await post(second.url, "/auth", null, { identityToken: aakash.token })).json()) as { token: string };
    for (const [bearer, role] of [
      [kAuth2.token, "owner"],
      [aAuth2.token, "driver"],
    ] as const) {
      const res = await fetch(`${second.url}/sessions`, { headers: { authorization: `Bearer ${bearer}` } });
      const mine = (await res.json()) as { sessions: Array<{ sessionId: string; role: string }> };
      expect(mine.sessions.find((s) => s.sessionId === sessionId)?.role).toBe(role);
    }

    // And the resumed loop takes a turn.
    const sent = await post(second.url, `/session/${sessionId}/message`, kAuth2.token, { text: "hello again" });
    expect(sent.status).toBe(202);
  });

  test("a rejoin does not distort replayed roles: first record wins", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sax-resume2-"));
    const ledgerPath = join(dir, "sessions.db");
    const registry = new IdentityRegistry({ org: "acme" });
    const kabir = registry.addUser("kabir");
    const aakash = registry.addUser("aakash");

    const first = makeServer(ledgerPath, registry, []);
    const kAuth = (await (await post(first.url, "/auth", null, { identityToken: kabir.token })).json()) as { token: string };
    const { sessionId } = (await (await post(first.url, "/session", kAuth.token)).json()) as { sessionId: string };
    // Driver invite first, then a viewer invite redeemed by the same person:
    // live behavior keeps driver, so replay must too.
    const d = (await (await post(first.url, `/session/${sessionId}/invite`, kAuth.token, {})).json()) as { token: string };
    await post(first.url, `/join/${d.token}`, null, { identityToken: aakash.token });
    const v = (await (await post(first.url, `/session/${sessionId}/invite`, kAuth.token, { role: "viewer" })).json()) as { token: string };
    await post(first.url, `/join/${v.token}`, null, { identityToken: aakash.token });
    first.server.stop();
    servers = servers.filter((s) => s !== first.server);

    const second = makeServer(ledgerPath, registry, []);
    second.server.resumeSessions();
    const aAuth = (await (await post(second.url, "/auth", null, { identityToken: aakash.token })).json()) as { token: string };
    const res = await fetch(`${second.url}/sessions`, { headers: { authorization: `Bearer ${aAuth.token}` } });
    const mine = (await res.json()) as { sessions: Array<{ sessionId: string; role: string }> };
    expect(mine.sessions.find((s) => s.sessionId === sessionId)?.role).toBe("driver");
  });

  test("solo sessions with no membership records are left alone", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sax-resume3-"));
    const ledgerPath = join(dir, "sessions.db");
    {
      // A chat session written straight to the ledger, never served.
      const ledger = new Ledger(ledgerPath);
      const sid = ledger.createSession();
      ledger.append(sid, { kind: "message.user", author: { kind: "user", id: "solo" }, payload: { text: "hi" } });
    }
    const registry = new IdentityRegistry({ org: "acme" });
    const rig = makeServer(ledgerPath, registry, []);
    expect(rig.server.resumeSessions()).toBe(0);
  });
});

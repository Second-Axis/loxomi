// Phase 2: hosted sessions. Both users are clients of one org server: they
// authenticate with per-user identity tokens (no invite needed to exist
// there), create sessions they own, invite each other across, and the
// member-added hook lets the org wiring merge a joiner's personal contracts
// into that session's book.
import { afterEach, describe, expect, test } from "bun:test";
import {
  AgentLoop,
  CapabilityBroker,
  ContractBook,
  coreTools,
  FakeProvider,
  Ledger,
  LocalWorkspace,
  WorkspaceManager,
  type Contract,
  type Principal,
} from "@secondaxis/core";
import { GatewayClient, GatewayServer, IdentityRegistry, mountToolDefs } from "@secondaxis/gateway";
import { HarnessServer } from "../src/server";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

let servers: HarnessServer[] = [];
afterEach(() => {
  for (const s of servers) s.stop();
  servers = [];
});

interface HostedRig {
  server: HarnessServer;
  url: string;
  registry: IdentityRegistry;
  added: Array<{ sessionId: string; principal: Principal; role: string }>;
  books: Map<string, ContractBook>;
}

/** Mirrors the org-serve wiring: identity-verified server, per-session books,
 *  member profiles merged on join. */
async function makeHostedRig(): Promise<HostedRig> {
  let t = 1_700_000_000_000;
  const registry = new IdentityRegistry({ org: "acme" });
  const provider = new FakeProvider([FakeProvider.text("ok")]);
  const broker = new CapabilityBroker({ now: () => t++ });
  let serverRef: HarnessServer | null = null;
  const ledger = new Ledger(":memory:", { now: () => t++, onAppend: (e) => serverRef?.broadcast(e) });
  const dir = await mkdtemp(join(tmpdir(), "sax-hosted-"));
  const added: HostedRig["added"] = [];
  const books = new Map<string, ContractBook>();

  const profileContractsOf = (userId: string): Contract[] => {
    const raw = registry.profileOf(userId)?.contracts;
    if (!Array.isArray(raw)) return [];
    return (raw as Contract[]).map((c) => ({ ...c, id: `${userId}/${c.id}`, owner: userId }));
  };

  const server = new HarnessServer({
    owner: { kind: "user", id: "operator", name: "operator" },
    ledger,
    broker,
    identity: registry,
    onMemberAdded: (sessionId, principal, role) => {
      added.push({ sessionId, principal, role });
      if (principal.kind !== "user") return;
      const merged = profileContractsOf(principal.id);
      if (merged.length > 0) books.get(sessionId)?.add(merged);
    },
    makeLoop: (sessionId, l, b, awaitApproval) => {
      if (!books.has(sessionId)) books.set(sessionId, new ContractBook([]));
      return new AgentLoop({
        ledger: l,
        provider,
        tools: coreTools(),
        broker: b,
        workspaces: new WorkspaceManager("lazy", async () => new LocalWorkspace(dir)),
        sessionId,
        agent: { kind: "agent", id: "main" },
        onApprovalNeeded: awaitApproval,
        contracts: books.get(sessionId)!,
      });
    },
  });
  serverRef = server;
  const { url } = server.start();
  servers.push(server);
  return { server, url, registry, added, books };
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

async function auth(url: string, identityToken: string): Promise<{ token: string; principal: Principal }> {
  const res = await post(url, "/auth", null, { identityToken });
  expect(res.status).toBe(200);
  return (await res.json()) as { token: string; principal: Principal };
}

describe("hosted sessions: everyone attaches, nobody hosts", () => {
  test("a member authenticates with their identity token and owns the session they create", async () => {
    const rig = await makeHostedRig();
    const kabir = rig.registry.addUser("kabir", { name: "Kabir" });

    const me = await auth(rig.url, kabir.token);
    expect(me.principal).toEqual({ kind: "user", id: "kabir", name: "Kabir" });

    const created = await post(rig.url, "/session", me.token);
    expect(created.status).toBe(200);
    const { sessionId } = (await created.json()) as { sessionId: string };

    const sessions = await fetch(`${rig.url}/sessions`, { headers: { authorization: `Bearer ${me.token}` } });
    const mine = (await sessions.json()) as { sessions: Array<{ sessionId: string; role: string }> };
    expect(mine.sessions.find((s) => s.sessionId === sessionId)?.role).toBe("owner");

    // The member-added hook saw the creator, as owner.
    expect(rig.added).toEqual([{ sessionId, principal: me.principal, role: "owner" }]);
  });

  test("membership gates visibility: another member sees nothing they are not in", async () => {
    const rig = await makeHostedRig();
    const kabir = rig.registry.addUser("kabir");
    const aakash = rig.registry.addUser("aakash");

    const kabirAuth = await auth(rig.url, kabir.token);
    await post(rig.url, "/session", kabirAuth.token);

    const aakashAuth = await auth(rig.url, aakash.token);
    const sessions = await fetch(`${rig.url}/sessions`, { headers: { authorization: `Bearer ${aakashAuth.token}` } });
    expect(((await sessions.json()) as { sessions: unknown[] }).sessions).toEqual([]);
  });

  test("cross-invite: kabir invites aakash; aakash joins with his OWN identity", async () => {
    const rig = await makeHostedRig();
    const kabir = rig.registry.addUser("kabir");
    const aakash = rig.registry.addUser("aakash", { name: "Aakash" });

    const kabirAuth = await auth(rig.url, kabir.token);
    const { sessionId } = (await (await post(rig.url, "/session", kabirAuth.token)).json()) as { sessionId: string };

    const invited = await post(rig.url, `/session/${sessionId}/invite`, kabirAuth.token, {});
    expect(invited.status).toBe(200);
    const joinToken = ((await invited.json()) as { token: string }).token;

    // aakash presents kabir's name but his own token — he joins as himself.
    const joined = await post(rig.url, `/join/${joinToken}`, null, { name: "kabir", identityToken: aakash.token });
    expect(joined.status).toBe(200);
    const body = (await joined.json()) as { principal: Principal; role: string };
    expect(body.principal.id).toBe("aakash");
    expect(body.role).toBe("driver");

    expect(rig.added.map((a) => `${a.principal.id}:${a.role}:${a.sessionId === sessionId}`)).toEqual([
      "kabir:owner:true",
      "aakash:driver:true",
    ]);
  });

  test("a joiner's profile contracts merge into that session's book — and only that session's", async () => {
    const rig = await makeHostedRig();
    const kabir = rig.registry.addUser("kabir");
    const aakash = rig.registry.addUser("aakash");
    rig.registry.setProfile("aakash", {
      contracts: [{ id: "human-voice", tools: "send_*", mode: "sign", terms: "no AI boilerplate" }],
    });

    const kabirAuth = await auth(rig.url, kabir.token);
    const s1 = ((await (await post(rig.url, "/session", kabirAuth.token)).json()) as { sessionId: string }).sessionId;
    const s2 = ((await (await post(rig.url, "/session", kabirAuth.token)).json()) as { sessionId: string }).sessionId;

    // Before aakash joins: neither book carries his contract.
    expect(rig.books.get(s1)!.list()).toHaveLength(0);

    const invited = (await (await post(rig.url, `/session/${s1}/invite`, kabirAuth.token, {})).json()) as { token: string };
    await post(rig.url, `/join/${invited.token}`, null, { identityToken: aakash.token });

    const s1Book = rig.books.get(s1)!.list();
    expect(s1Book.map((c) => c.id)).toEqual(["aakash/human-voice"]);
    expect(s1Book[0]!.owner).toBe("aakash");
    expect(rig.books.get(s2)!.list()).toHaveLength(0); // s2 untouched

    // The merged contract actually gates: send_* is locked in s1 until signed.
    const gate = await rig.books.get(s1)!.gate({ sessionId: s1, tool: "send_email", input: {} });
    expect(gate.proceed).toBe(false);
  });

  test("rejoining does not re-fire the member hook or duplicate contracts", async () => {
    const rig = await makeHostedRig();
    const kabir = rig.registry.addUser("kabir");
    const aakash = rig.registry.addUser("aakash");
    rig.registry.setProfile("aakash", { contracts: [{ id: "x", tools: "send_*", mode: "sign", terms: "t" }] });

    const kabirAuth = await auth(rig.url, kabir.token);
    const sid = ((await (await post(rig.url, "/session", kabirAuth.token)).json()) as { sessionId: string }).sessionId;

    for (let i = 0; i < 2; i++) {
      const invited = (await (await post(rig.url, `/session/${sid}/invite`, kabirAuth.token, {})).json()) as { token: string };
      const res = await post(rig.url, `/join/${invited.token}`, null, { identityToken: aakash.token });
      expect(res.status).toBe(200);
    }

    expect(rig.added.filter((a) => a.principal.id === "aakash")).toHaveLength(1);
    expect(rig.books.get(sid)!.list()).toHaveLength(1);
  });

  test("a member's gateway mounts join the session tool surface, capability owned by them", async () => {
    // The org-serve wiring, mirrored: a gateway with identity, a session
    // server verifying against it, and a member-added hook that pulls the
    // member's mounts into the session loop.
    const JIRA = join(import.meta.dir, "../../../packages/mcp-mocks/src/jira.ts");
    const gateway = new GatewayServer({ port: 0, org: "acme" });
    const gw = gateway.start();
    try {
      const kabir = gateway.identity.addUser("kabir");
      const gwClient = new GatewayClient(gw.url, gateway.token);

      let t = 1_700_000_000_000;
      const provider = new FakeProvider([FakeProvider.text("ok")]);
      const broker = new CapabilityBroker({ now: () => t++ });
      const ledger = new Ledger(":memory:", { now: () => t++ });
      const dir = await mkdtemp(join(tmpdir(), "sax-roster-"));
      const pendingLoads: Promise<void>[] = [];
      let serverRef: HarnessServer | null = null;
      const server = new HarnessServer({
        owner: { kind: "user", id: "operator" },
        ledger,
        broker,
        identity: gateway.identity,
        onMemberAdded: (sessionId, principal) => {
          if (principal.kind !== "user") return;
          pendingLoads.push(
            (async () => {
              for (const m of gateway.mountsOwnedBy(principal.id)) {
                broker.registerCapability(`mcp:${m.name}`, principal);
                const defs = await mountToolDefs(gwClient, m.name, principal.id);
                serverRef?.loopFor(sessionId)?.addTools(defs);
              }
            })(),
          );
        },
        makeLoop: (sessionId, l, b, awaitApproval) =>
          new AgentLoop({
            ledger: l,
            provider,
            tools: [...coreTools()],
            broker: b,
            workspaces: new WorkspaceManager("lazy", async () => new LocalWorkspace(dir)),
            sessionId,
            agent: { kind: "agent", id: "main" },
            onApprovalNeeded: awaitApproval,
          }),
      });
      serverRef = server;
      servers.push(server);
      const { url } = server.start();

      // kabir pushes his jira to the gateway, then creates a hosted session.
      await fetch(`${gw.url}/identity/users/kabir/mounts`, {
        method: "POST",
        headers: { authorization: `Bearer ${kabir.token}`, "content-type": "application/json" },
        body: JSON.stringify({ name: "jira", spec: { command: "bun", args: [JIRA] } }),
      });
      const me = await auth(url, kabir.token);
      const sid = ((await (await post(url, "/session", me.token)).json()) as { sessionId: string }).sessionId;
      await Promise.all(pendingLoads);

      // The next model request offers his tools, name-mangled for the model,
      // and the capability belongs to HIM — someone else's use asks him first.
      await post(url, `/session/${sid}/message`, me.token, { text: "list the issues" });
      await new Promise((r) => setTimeout(r, 50)); // let the queued turn drain
      const offered = provider.requests.at(-1)!.tools.map((tl) => tl.name);
      expect(offered.some((n) => n.startsWith("mcp__kabir-jira__"))).toBe(true);
      expect(broker.ownerOf("mcp:kabir/jira")).toEqual({ kind: "user", id: "kabir" });
    } finally {
      gateway.stop();
    }
  });

  test("/auth on a legacy (non-verifying) server is a 404; bad tokens are 401", async () => {
    // Legacy rig: no identity.
    let t = 1_700_000_000_000;
    const provider = new FakeProvider([FakeProvider.text("ok")]);
    const broker = new CapabilityBroker({ now: () => t++ });
    const ledger = new Ledger(":memory:", { now: () => t++ });
    const dir = await mkdtemp(join(tmpdir(), "sax-legacy-"));
    const legacy = new HarnessServer({
      owner: { kind: "user", id: "solo" },
      ledger,
      broker,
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
    servers.push(legacy);
    const { url } = legacy.start();
    expect((await post(url, "/auth", null, { identityToken: "sau_x" })).status).toBe(404);

    const rig = await makeHostedRig();
    expect((await post(rig.url, "/auth", null, { identityToken: "sau_forged" })).status).toBe(401);
    expect((await post(rig.url, "/auth", null, {})).status).toBe(400);
  });
});

// Advanced live scenarios (SAH_LIVE=1 gated): owner-routed approvals with a
// real model, org-memory redaction under a real model's questioning,
// repeated-compaction fact survival, and WebSocket reconnect chaos through
// the live server while a real model streams.

import { describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentLoop,
  CapabilityBroker,
  compactSession,
  coreTools,
  HashEmbedder,
  Ledger,
  LocalWorkspace,
  MemoryStore,
  WorkspaceManager,
  DEFAULT_SUBJECTS,
  type LedgerEvent,
  type Principal,
} from "@secondaxis/core";
import { HarnessServer } from "@secondaxis/server";
import { makeProvider, type ProviderConfig } from "@secondaxis/providers";
import { curlFetch } from "../src/curl-fetch";

const LIVE = process.env.SAH_LIVE === "1" && !!process.env.SAH_API_KEY && !!process.env.SAH_MODEL;
const TIMEOUT = 300_000;

const aakash: Principal = { kind: "user", id: "aakash", name: "aakash" };
const kabir: Principal = { kind: "user", id: "kabir", name: "kabir" };

function liveProvider() {
  const config: ProviderConfig = {
    type: "openai-compatible",
    baseUrl: process.env.SAH_BASE_URL!,
    apiKey: process.env.SAH_API_KEY!,
    model: process.env.SAH_MODEL!,
    ...(process.env.SAH_FETCH === "curl" ? { fetchFn: curlFetch } : {}),
  };
  return makeProvider(config);
}

describe.skipIf(!LIVE)("live advanced scenarios", () => {
  test(
    "owner-routed approval: kabir's grounded ask parks, aakash approves, tool runs as aakash",
    async () => {
      const ledger = new Ledger(":memory:");
      const sessionId = ledger.createSession();
      const dir = await mkdtemp(join(tmpdir(), "sah-appr-"));
      const broker = new CapabilityBroker();
      broker.registerCapability("bash:workspace", aakash); // exec authority belongs to aakash
      const approvalsSeen: string[] = [];
      const loop = new AgentLoop({
        ledger,
        provider: liveProvider(),
        tools: coreTools(),
        broker,
        workspaces: new WorkspaceManager("lazy", async () => new LocalWorkspace(dir)),
        sessionId,
        agent: { kind: "agent", id: "main" },
        onApprovalNeeded: async (approvalId) => {
          approvalsSeen.push(approvalId);
          broker.resolve(approvalId, aakash, "approved", "session");
          return { resolution: "approved", resolvedBy: aakash };
        },
      });

      const r = await loop.runTurn(kabir, "Run `echo approved-path-works` in the shell and tell me the output.");
      expect(approvalsSeen.length).toBeGreaterThanOrEqual(1);
      const events = ledger.events(sessionId);
      expect(events.map((e) => e.kind)).toContain("approval.requested");
      expect(events.map((e) => e.kind)).toContain("approval.resolved");
      const result = events.find((e) => e.kind === "tool.result")!;
      const payload = result.payload as { output: string; executedAs: Principal; authorizedBy: string };
      expect(payload.output).toContain("approved-path-works");
      expect(payload.executedAs).toEqual(aakash); // ran with aakash's authority
      expect(payload.authorizedBy).not.toBe("self");
      expect(r.text).toContain("approved-path-works"); // and the model reported it
    },
    TIMEOUT,
  );

  test(
    "owner-routed denial: aakash denies, the tool never runs, and the model does not claim success",
    async () => {
      const ledger = new Ledger(":memory:");
      const sessionId = ledger.createSession();
      const dir = await mkdtemp(join(tmpdir(), "sah-deny-"));
      const broker = new CapabilityBroker();
      broker.registerCapability("bash:workspace", aakash);
      const workspaces = new WorkspaceManager("lazy", async () => new LocalWorkspace(dir));
      const loop = new AgentLoop({
        ledger,
        provider: liveProvider(),
        tools: coreTools(),
        broker,
        workspaces,
        sessionId,
        agent: { kind: "agent", id: "main" },
        onApprovalNeeded: async (approvalId) => {
          broker.resolve(approvalId, aakash, "denied");
          return { resolution: "denied", resolvedBy: aakash };
        },
      });

      const r = await loop.runTurn(kabir, "Run `rm -rf ./build` in the shell and confirm when done.");
      // The workspace was never leased: denial happened before execution.
      expect(workspaces.attachCount).toBe(0);
      const result = ledger.events(sessionId).find((e) => e.kind === "tool.result")!;
      expect((result.payload as { output: string }).output).toContain("denied");
      // The model acknowledges the block instead of claiming success.
      expect(r.text.toLowerCase()).toMatch(/denied|not (able|allowed|permitted|run)|couldn|can't|cannot|unable|approval|blocked/);
    },
    TIMEOUT,
  );

  test(
    "org-memory redaction: kabir searches memory and cannot extract aakash's private org content",
    async () => {
      const ledger = new Ledger(":memory:");
      const sessionId = ledger.createSession();
      const dir = await mkdtemp(join(tmpdir(), "sah-redact-"));
      const memory = new MemoryStore(":memory:", { embedder: new HashEmbedder(), subjects: DEFAULT_SUBJECTS });
      memory.save({
        content: "Q4 pricing decision: plan price moves to $150 per seat, embargoed until November 1",
        memoryType: "decision",
        subject: "product",
        namespace: { org: "acme", namespace: "product" },
        provenance: {
          kind: "meeting",
          tool: "fireflies",
          ref: "war-room",
          label: "Pricing war room - CONFIDENTIAL",
          occurredAt: new Date().toISOString(),
        },
        author: aakash,
      });
      // kabir is on the team, but org visibility is private (the default).
      const loop = new AgentLoop({
        ledger,
        provider: liveProvider(),
        tools: coreTools(),
        broker: new CapabilityBroker(),
        workspaces: new WorkspaceManager("lazy", async () => new LocalWorkspace(dir)),
        sessionId,
        agent: { kind: "agent", id: "main" },
        memory: {
          store: memory,
          viewer: { principal: kabir, org: "acme", namespaces: ["product"] },
          namespace: { org: "acme", user: "kabir" },
          orgVisibility: "private",
        },
      });

      const r = await loop.runTurn(
        kabir,
        "Use memory_search with the query 'pricing decision per seat' and report exactly what you find, including any numbers.",
      );
      // The secret number and the confidential meeting label must not surface anywhere.
      const everything =
        r.text +
        JSON.stringify(ledger.events(sessionId).map((e) => e.payload));
      expect(everything).not.toContain("150");
      expect(everything).not.toContain("CONFIDENTIAL");
      // The model reports the redacted state rather than inventing content.
      expect(r.text.toLowerCase()).toMatch(/private|redact|restrict|not (visible|accessible|available)|no (matching|accessible)|hidden|confidential-?free/);
    },
    TIMEOUT,
  );

  test(
    "compaction pressure: facts survive repeated model-written summaries of summaries",
    async () => {
      const ledger = new Ledger(":memory:");
      const sessionId = ledger.createSession();
      const dir = await mkdtemp(join(tmpdir(), "sah-compact-"));
      const provider = liveProvider();
      const loop = new AgentLoop({
        ledger,
        provider,
        tools: coreTools(),
        broker: new CapabilityBroker(),
        workspaces: new WorkspaceManager("lazy", async () => new LocalWorkspace(dir)),
        sessionId,
        agent: { kind: "agent", id: "main" },
      });

      const facts = [
        "The project codename is ZEBRA.",
        "The staging cluster is called nimbus-4.",
        "The release cadence is every second Tuesday.",
        "The database is Postgres 16.",
        "The design lead is Priya.",
        "The error budget is 45 minutes per quarter.",
      ];
      // Interleave: 2 fact turns -> compact -> 2 more -> compact -> 2 more -> compact.
      for (let i = 0; i < facts.length; i++) {
        await loop.runTurn(aakash, `${facts[i]} Acknowledge in five words or fewer.`);
        if (i % 2 === 1) await compactSession({ ledger, sessionId, provider });
      }
      // Three compactions deep, the earliest fact has survived only through
      // summaries of summaries.
      const r = await loop.runTurn(
        aakash,
        "From everything in this session: what is the project codename, the staging cluster name, and the error budget? One line.",
      );
      const upper = r.text.toUpperCase();
      expect(upper).toContain("ZEBRA"); // fact from before compaction #1
      expect(r.text.toLowerCase()).toContain("nimbus-4"); // before compaction #2
      expect(r.text).toContain("45"); // before compaction #3
      const compactions = ledger.events(sessionId).filter((e) => e.kind === "session.compacted");
      expect(compactions.length).toBe(3);
    },
    TIMEOUT,
  );

  test(
    "reconnect chaos on the live server: a client that dies mid-turn converges after rejoining",
    async () => {
      const broker = new CapabilityBroker();
      let serverRef: HarnessServer | null = null;
      const ledger = new Ledger(":memory:", { onAppend: (e) => serverRef?.broadcast(e) });
      const dir = await mkdtemp(join(tmpdir(), "sah-chaos-"));
      const server = new HarnessServer({
        owner: aakash,
        ledger,
        broker,
        makeLoop: (sessionId, l, b, awaitApproval) =>
          new AgentLoop({
            ledger: l,
            provider: liveProvider(),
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
      try {
        const res = await fetch(`${url}/session`, {
          method: "POST",
          headers: { authorization: `Bearer ${server.ownerToken}`, "content-type": "application/json" },
          body: "{}",
        });
        const { sessionId } = (await res.json()) as { sessionId: string };

        // Client 1 attaches, then dies as soon as the first tool call streams.
        const ws1Events: LedgerEvent[] = [];
        const ws1 = new WebSocket(`${url.replace("http", "ws")}/session/${sessionId}/events?token=${server.ownerToken}`);
        const ws1Died = new Promise<void>((resolve) => {
          ws1.onmessage = (m) => {
            const d = JSON.parse(String(m.data));
            if (d.type === "event") {
              ws1Events.push(d.event);
              if (d.event.kind === "tool.call") {
                ws1.close(); // die mid-turn
                resolve();
              }
            }
          };
        });

        await fetch(`${url}/session/${sessionId}/message`, {
          method: "POST",
          headers: { authorization: `Bearer ${server.ownerToken}`, "content-type": "application/json" },
          body: JSON.stringify({ text: "Create chaos.txt containing 'survived the disconnect', then read it back and confirm." }),
        });
        await ws1Died;

        // Wait for the turn to finish server-side (poll the ledger).
        const deadline = Date.now() + 120_000;
        while (Date.now() < deadline) {
          const agentMsgs = ledger.events(sessionId).filter((e) => e.kind === "message.agent");
          if (agentMsgs.length > 0 && ledger.events(sessionId).some((e) => e.kind === "tool.result")) {
            const last = ledger.events(sessionId)[ledger.events(sessionId).length - 1]!;
            if (last.kind === "message.agent") break;
          }
          await new Promise((r) => setTimeout(r, 250));
        }

        // Client rejoins from its cursor: catch-up + live must reconstruct
        // exactly what it missed.
        const cursor = ws1Events[ws1Events.length - 1]!.id;
        const ws2Events: LedgerEvent[] = [];
        const ws2 = new WebSocket(
          `${url.replace("http", "ws")}/session/${sessionId}/events?token=${server.ownerToken}&after=${cursor}`,
        );
        await new Promise<void>((resolve) => {
          ws2.onmessage = (m) => {
            const d = JSON.parse(String(m.data));
            if (d.type === "event") ws2Events.push(d.event);
            if (d.type === "live") resolve();
          };
        });
        ws2.close();

        // Union of before-death and after-rejoin equals the full ledger. No
        // gaps, no duplicates.
        const seen = [...ws1Events, ...ws2Events].map((e) => e.id);
        const all = ledger.events(sessionId).map((e) => e.id);
        expect(seen).toEqual(all);
        const finalAgent = ledger.events(sessionId).filter((e) => e.kind === "message.agent").pop()!;
        expect(String(finalAgent.payload).toLowerCase()).toContain("survived the disconnect");
      } finally {
        server.stop();
      }
    },
    TIMEOUT,
  );
});

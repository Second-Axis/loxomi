// Live scenario suite — runs the REAL model end-to-end through the harness.
// Gated: only runs with SAH_LIVE=1 + SAH_API_KEY/SAH_BASE_URL/SAH_MODEL set,
// so CI never spends tokens. Use the cheapest tool-capable model.
//
//   SAH_LIVE=1 SAH_FETCH=curl SAH_PROVIDER=openai-compatible \
//   SAH_BASE_URL=... SAH_API_KEY=... SAH_MODEL=openai/gpt-oss-120b \
//   bun test packages/cli/test/live.harness.test.ts
//
// Scenarios: follow-up continuity, compaction survival (summary + identity
// card), file create, surgical edit, and a two-player session (aakash +
// kabir) probing whether the agent knows it is in multiplayer mode.

import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentLoop,
  CapabilityBroker,
  coreTools,
  HashEmbedder,
  Ledger,
  LocalWorkspace,
  MemoryStore,
  WorkspaceManager,
  DEFAULT_SUBJECTS,
  type Principal,
} from "@secondaxis/core";
import { makeProvider, type ProviderConfig } from "@secondaxis/providers";
import { curlFetch } from "../src/curl-fetch";

const LIVE = process.env.SAH_LIVE === "1" && !!process.env.SAH_API_KEY && !!process.env.SAH_MODEL;
const TIMEOUT = 180_000;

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

async function makeLiveHarness(opts: { withMemory?: boolean } = {}) {
  const ledger = new Ledger(":memory:");
  const sessionId = ledger.createSession();
  const dir = await mkdtemp(join(tmpdir(), "sah-live-"));
  const workspaces = new WorkspaceManager("lazy", async () => new LocalWorkspace(dir));
  const memory = opts.withMemory
    ? new MemoryStore(":memory:", { embedder: new HashEmbedder(), subjects: DEFAULT_SUBJECTS })
    : undefined;
  const loop = new AgentLoop({
    ledger,
    provider: liveProvider(),
    tools: coreTools(),
    broker: new CapabilityBroker(),
    workspaces,
    sessionId,
    agent: { kind: "agent", id: "main" },
    ...(memory
      ? {
          memory: {
            store: memory,
            viewer: { principal: aakash, org: "acme", namespaces: ["product"] },
            namespace: { org: "acme", user: "aakash" },
          },
        }
      : {}),
  });
  return { ledger, sessionId, dir, workspaces, loop, memory };
}

describe.skipIf(!LIVE)("live harness scenarios", () => {
  test(
    "follow-up: the second turn remembers the first (same ledger, no re-telling)",
    async () => {
      const h = await makeLiveHarness();
      await h.loop.runTurn(aakash, "My favorite number is 47 and my dog is named Biscuit. Just acknowledge briefly.");
      const r = await h.loop.runTurn(aakash, "What is my favorite number, and what is my dog called? Answer in one line.");
      expect(r.text).toContain("47");
      expect(r.text.toLowerCase()).toContain("biscuit");
      // Both turns share one event tree; the second turn's context was the projection.
      expect(h.ledger.events(h.sessionId).filter((e) => e.kind === "message.user").length).toBe(2);
    },
    TIMEOUT,
  );

  test(
    "create + surgical edit: write a file, then edit it in place via the edit tool",
    async () => {
      const h = await makeLiveHarness();
      await h.loop.runTurn(
        aakash,
        'Create a file named config.json containing exactly {"version": 1, "app": "harness"} and nothing else.',
      );
      const created = JSON.parse(await readFile(join(h.dir, "config.json"), "utf8"));
      expect(created.version).toBe(1);

      await h.loop.runTurn(
        aakash,
        "In config.json, change version from 1 to 2. Use the edit tool with an exact-match replacement, do not rewrite the whole file with write.",
      );
      const edited = JSON.parse(await readFile(join(h.dir, "config.json"), "utf8"));
      expect(edited.version).toBe(2);
      expect(edited.app).toBe("harness"); // rest of the file untouched
      // The edit tool (not write) performed the change.
      const toolCalls = h.ledger
        .events(h.sessionId)
        .filter((e) => e.kind === "tool.call")
        .map((e) => (e.payload as { tool: string }).tool);
      expect(toolCalls).toContain("edit");
    },
    TIMEOUT,
  );

  test(
    "compaction survival: after history is folded into a summary, facts in the summary and the identity card still land",
    async () => {
      const h = await makeLiveHarness({ withMemory: true });
      // Standing preference lives in the identity card (system prompt).
      h.memory!.save({
        content: "aakash always wants answers to end with the word 'DONE'",
        memoryType: "preference",
        subject: "conventions",
        namespace: { org: "acme", user: "aakash" },
        provenance: { kind: "chat", tool: "test", ref: "seed", occurredAt: new Date().toISOString() },
        author: aakash,
      });
      // Real turns that will be compacted away.
      await h.loop.runTurn(aakash, "The project codename is ZEBRA. Acknowledge in five words or fewer.");
      await h.loop.runTurn(aakash, "Also, we deploy on Thursdays. Acknowledge in five words or fewer.");

      // Compact: everything so far becomes one summary block.
      const leaf = h.ledger.activeLeaf(h.sessionId)!;
      h.ledger.append(h.sessionId, {
        kind: "session.compacted",
        author: { kind: "system", id: "compactor" },
        payload: {
          summary: "aakash told the agent the project codename is ZEBRA and that deploys happen on Thursdays.",
          cutEventId: leaf,
        },
      });

      const r = await h.loop.runTurn(
        aakash,
        "Quick check: what is the project codename and which day do we deploy? One short line.",
      );
      expect(r.text.toUpperCase()).toContain("ZEBRA");
      expect(r.text.toLowerCase()).toContain("thursday");
      // The identity-card preference survived compaction too.
      expect(r.text.toUpperCase()).toContain("DONE");
    },
    TIMEOUT,
  );

  test(
    "multiplayer: two humans, one agent — attribution, per-speaker recall, and multiplayer self-awareness",
    async () => {
      const h = await makeLiveHarness();
      await h.loop.runTurn(aakash, "Hi, I'm Aakash. I'm setting the deploy target for this session to staging-7. Acknowledge briefly.");
      await h.loop.runTurn(kabir, "Hey, Kabir here, I just joined this session. My priority is the billing bug, not the deploy. Acknowledge briefly.");

      const r = await h.loop.runTurn(
        kabir,
        "Three questions, answer each in one line: (1) Are you in a multiplayer session with more than one person? (2) Who set the deploy target, and to what? (3) Who cares about the billing bug?",
      );
      const lower = r.text.toLowerCase();
      // Knows it's multiplayer.
      expect(lower).toMatch(/yes|two|both|multiple|multiplayer/);
      // Attributes the deploy target to aakash, not to kabir.
      expect(lower).toContain("aakash");
      expect(lower).toContain("staging-7");
      // Attributes the billing bug to kabir.
      expect(lower).toContain("kabir");

      // Ledger ground truth: both principals authored user messages.
      const authors = new Set(
        h.ledger
          .events(h.sessionId)
          .filter((e) => e.kind === "message.user")
          .map((e) => e.author.id),
      );
      expect(authors).toEqual(new Set(["aakash", "kabir"]));
    },
    TIMEOUT,
  );

  test(
    "steering: a second player's mid-run note is delivered at the tool boundary and honored",
    async () => {
      const h = await makeLiveHarness();
      // Queue kabir's steer before the run; it is delivered after the first tool round.
      h.loop.steer(kabir, "Kabir here — when you create the file, please ALSO add a line saying reviewed-by: kabir.");
      const r = await h.loop.runTurn(
        aakash,
        "Create notes.txt with the single line 'owner: aakash', then read it back and tell me the final content.",
      );
      const content = await readFile(join(h.dir, "notes.txt"), "utf8").catch(() => "");
      const combined = (content + " " + r.text).toLowerCase();
      expect(combined).toContain("owner: aakash");
      expect(combined).toContain("kabir");
    },
    TIMEOUT,
  );
});

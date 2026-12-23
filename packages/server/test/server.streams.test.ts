// Parallel streams over the wire: Kabir branches, works in an isolated
// stream, merges back — the main conversation knows WHO did WHAT without
// ever seeing the stream's transcript. Real server, no model (FakeProvider).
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
  type Provider,
  type ProviderEvent,
  type ProviderRequest,
  type ScriptedTurn,
} from "@secondaxis/core";
import { HarnessServer } from "../src/server";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const alice: Principal = { kind: "user", id: "alice", name: "alice" };

/** FakeProvider that can hold selected calls at the gate until released —
 *  how we prove two streams genuinely run at the same time. */
class GateProvider implements Provider {
  readonly id = "fake:gate";
  private inner: FakeProvider;
  private gates: Map<number, Promise<void>>;
  private calls = 0;

  constructor(turns: ScriptedTurn[], gates: Map<number, Promise<void>> = new Map()) {
    this.inner = new FakeProvider(turns);
    this.gates = gates;
  }

  async *stream(req: ProviderRequest): AsyncIterable<ProviderEvent> {
    const gate = this.gates.get(this.calls++);
    if (gate) await gate;
    yield* this.inner.stream(req);
  }
}

interface Rig {
  server: HarnessServer;
  url: string;
  ledger: Ledger;
  provider: FakeProvider | GateProvider;
  fake: FakeProvider;
  madeWorkspaces: Array<{ streamId: string; dirGiven: string | undefined }>;
}

let rigs: Rig[] = [];
afterEach(() => {
  for (const r of rigs) r.server.stop();
  rigs = [];
});

async function makeRig(
  provider: FakeProvider | GateProvider,
  opts: {
    createWs?: boolean;
    mergeResult?: { ok: boolean; output: string };
    /** Successive mergeStreamWorkspace results (conflict-then-retry tests). */
    mergeResults?: Array<{ ok: boolean; output: string }>;
    workspaceBranch?: (sessionId: string, workspaceDir?: string) => string | null;
  } = {},
): Promise<Rig> {
  let t = 1_700_000_000_000;
  const broker = new CapabilityBroker({ now: () => t++ });
  let serverRef: HarnessServer | null = null;
  const ledger = new Ledger(":memory:", { now: () => t++, onAppend: (e) => serverRef?.broadcast(e) });
  const dir = await mkdtemp(join(tmpdir(), "sah-streams-"));
  const madeWorkspaces: Rig["madeWorkspaces"] = [];
  const mergeQueue = opts.mergeResults ? [...opts.mergeResults] : undefined;
  const server = new HarnessServer({
    owner: alice,
    ledger,
    broker,
    makeLoop: (sessionId, l, b, awaitApproval, _roster, loopOpts) => {
      return new AgentLoop({
        ledger: l,
        provider,
        tools: [...coreTools(), ...(loopOpts?.extraTools ?? [])],
        broker: b,
        workspaces: new WorkspaceManager("lazy", async () => new LocalWorkspace(loopOpts?.workspaceDir ?? dir)),
        sessionId,
        agent: { kind: "agent", id: "main" },
        ...(loopOpts?.extraSystem ? { systemBlocks: loopOpts.extraSystem } : {}),
        onApprovalNeeded: awaitApproval,
      });
    },
    ...(opts.createWs
      ? {
          createStreamWorkspace: async (_sessionId: string, streamId: string) => {
            const wt = join(dir, `wt-${streamId}`);
            madeWorkspaces.push({ streamId, dirGiven: wt });
            return { dir: wt };
          },
        }
      : {}),
    ...(mergeQueue
      ? { mergeStreamWorkspace: async () => mergeQueue.shift() ?? { ok: true, output: "merged" } }
      : opts.mergeResult
        ? { mergeStreamWorkspace: async () => opts.mergeResult! }
        : {}),
    ...(opts.workspaceBranch ? { workspaceBranch: opts.workspaceBranch } : {}),
  });
  serverRef = server;
  const { url } = server.start();
  const fake = provider instanceof GateProvider ? (provider as unknown as { inner: FakeProvider }).inner : provider;
  const rig = { server, url, ledger, provider, fake, madeWorkspaces };
  rigs.push(rig);
  return rig;
}

const api = (url: string, token: string) => ({
  post: (path: string, body?: unknown) =>
    fetch(`${url}${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body === undefined ? "{}" : JSON.stringify(body),
    }),
  get: (path: string) => fetch(`${url}${path}`, { headers: { authorization: `Bearer ${token}` } }),
});

async function until(pred: () => boolean, ms = 3000): Promise<void> {
  const t0 = Date.now();
  while (!pred()) {
    if (Date.now() - t0 > ms) throw new Error("timeout waiting for condition");
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe("parallel streams over HTTP", () => {
  test("branch → stream works in isolation → main leaf never moves", async () => {
    const rig = await makeRig(
      new FakeProvider([FakeProvider.text("main says hi"), FakeProvider.text("stream did the auth work")]),
    );
    const as = api(rig.url, rig.server.ownerToken);
    const { sessionId } = (await (await as.post("/session")).json()) as { sessionId: string };

    await as.post(`/session/${sessionId}/message`, { text: "hello" });
    await until(() => rig.ledger.events(sessionId).some((e) => e.kind === "message.agent"));

    const branchRes = await as.post(`/session/${sessionId}/branch`, { task: "refactor auth" });
    expect(branchRes.status).toBe(200);
    const { streamId } = (await branchRes.json()) as { streamId: string };

    // branch.started landed on the MAIN line and is now the main leaf.
    const started = rig.ledger.events(sessionId).find((e) => e.kind === "branch.started")!;
    expect((started.payload as { by: string; task: string }).task).toBe("refactor auth");
    expect(rig.ledger.activeLeaf(sessionId)).toBe(started.id);

    // Session info advertises the stream.
    const info = (await (await as.get(`/session/${sessionId}`)).json()) as {
      streams: Array<{ streamId: string; task: string | null; startedBy: string | null }>;
    };
    expect(info.streams.map((s) => s.streamId)).toEqual([streamId]);
    expect(info.streams[0]!.task).toBe("refactor auth");
    expect(info.streams[0]!.startedBy).toBe("user:alice");

    // Work happens on the stream…
    const msgRes = await as.post(`/session/${sessionId}/stream/${streamId}/message`, { text: "do the work" });
    expect(msgRes.status).toBe(202);
    await until(() =>
      rig.ledger.events(sessionId).some((e) => e.kind === "message.agent" && e.streamId === streamId),
    );

    // …and the main line is untouched: same leaf, no stream events on its path.
    expect(rig.ledger.activeLeaf(sessionId)).toBe(started.id);
    const mainLine = rig.ledger.branch(sessionId);
    expect(mainLine.some((e) => e.streamId !== undefined)).toBe(false);
    expect(mainLine.map((e) => e.payload)).not.toContain("do the work");
    // Every stream event is tagged so clients can filter by pane.
    const streamEvents = rig.ledger.events(sessionId).filter((e) => e.streamId === streamId);
    expect(streamEvents.map((e) => e.kind)).toEqual(["message.user", "message.agent", "turn.completed"]);
  });

  test("the main model sees WHO branched and the merge summary — never the transcript", async () => {
    const rig = await makeRig(
      new FakeProvider([
        FakeProvider.text("secret stream transcript detail"),
        FakeProvider.text("main reply after merge"),
      ]),
    );
    const as = api(rig.url, rig.server.ownerToken);
    const { sessionId } = (await (await as.post("/session")).json()) as { sessionId: string };

    const { streamId } = (await (
      await as.post(`/session/${sessionId}/branch`, { task: "tighten rate limits" })
    ).json()) as { streamId: string };
    await as.post(`/session/${sessionId}/stream/${streamId}/message`, { text: "please tighten them" });
    await until(() =>
      rig.ledger.events(sessionId).some((e) => e.kind === "message.agent" && e.streamId === streamId),
    );

    // Merge: summary defaults to the stream's final agent message.
    const mergeRes = await as.post(`/session/${sessionId}/stream/${streamId}/merge`);
    expect(mergeRes.status).toBe(200);
    const merged = (await mergeRes.json()) as { merged: boolean; mergeOk: boolean; summary: string };
    expect(merged.merged).toBe(true);
    expect(merged.mergeOk).toBe(true); // no workspace callbacks → shared workspace, trivially ok
    expect(merged.summary).toBe("secret stream transcript detail");

    // The stream is gone from the roster of streams.
    const info = (await (await as.get(`/session/${sessionId}`)).json()) as { streams: unknown[] };
    expect(info.streams).toHaveLength(0);

    // Now the main conversation continues — what does the model actually see?
    await as.post(`/session/${sessionId}/message`, { text: "so, where are we?" });
    await until(
      () => rig.ledger.branch(sessionId).some((e) => e.kind === "message.agent" && e.streamId === undefined),
    );
    const mainReq = rig.fake.requests[rig.fake.requests.length - 1]!;
    const seen = mainReq.messages.map((m) => m.text).join("\n");
    expect(seen).toContain("alice started a parallel stream: tighten rate limits");
    expect(seen).toContain("parallel stream merged. Summary: secret stream transcript detail");
    // The stream's USER prompt never leaks into the main context.
    expect(seen).not.toContain("please tighten them");
  });

  test("workspace callbacks: stream loop gets the isolated dir; merge failure is surfaced honestly", async () => {
    const rig = await makeRig(new FakeProvider([FakeProvider.text("did risky work")]), {
      createWs: true,
      mergeResult: { ok: false, output: "CONFLICT (content): auth.ts" },
    });
    const as = api(rig.url, rig.server.ownerToken);
    const { sessionId } = (await (await as.post("/session")).json()) as { sessionId: string };

    const branch = (await (
      await as.post(`/session/${sessionId}/branch`, { task: "risky refactor" })
    ).json()) as { streamId: string; workspaceDir?: string };
    expect(branch.workspaceDir).toBeDefined();
    expect(rig.madeWorkspaces.map((w) => w.streamId)).toEqual([branch.streamId]);

    await as.post(`/session/${sessionId}/stream/${branch.streamId}/message`, { text: "go" });
    await until(() =>
      rig.ledger.events(sessionId).some((e) => e.kind === "message.agent" && e.streamId === branch.streamId),
    );

    const merged = (await (
      await as.post(`/session/${sessionId}/stream/${branch.streamId}/merge`)
    ).json()) as { mergeOk: boolean; mergeOutput: string };
    expect(merged.mergeOk).toBe(false);
    expect(merged.mergeOutput).toContain("CONFLICT");

    // The failure is in the ledger too — the main conversation will know.
    const evt = rig.ledger.events(sessionId).find((e) => e.kind === "branch.merged")!;
    expect((evt.payload as { mergeOk: boolean }).mergeOk).toBe(false);
  });

  test("main and stream answer CONCURRENTLY — neither queues behind the other", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    // Call 0 (main's turn) blocks at the gate; call 1 (stream) flows freely.
    const provider = new GateProvider(
      [FakeProvider.text("stream reply"), FakeProvider.text("main reply")],
      new Map([[0, gate]]),
    );
    const rig = await makeRig(provider);
    const as = api(rig.url, rig.server.ownerToken);
    const { sessionId } = (await (await as.post("/session")).json()) as { sessionId: string };
    const { streamId } = (await (await as.post(`/session/${sessionId}/branch`, { task: "side quest" })).json()) as {
      streamId: string;
    };

    // Main goes first and hangs at the model.
    const mainAck = (await (await as.post(`/session/${sessionId}/message`, { text: "long main turn" })).json()) as {
      accepted?: boolean;
    };
    expect(mainAck.accepted).toBe(true);
    await new Promise((r) => setTimeout(r, 30));

    // Stream message is ACCEPTED (not queued) and completes while main hangs.
    const streamAck = (await (
      await as.post(`/session/${sessionId}/stream/${streamId}/message`, { text: "quick stream turn" })
    ).json()) as { accepted?: boolean; queued?: boolean };
    expect(streamAck.accepted).toBe(true);
    expect(streamAck.queued).toBeUndefined();

    await until(() =>
      rig.ledger.events(sessionId).some((e) => e.kind === "message.agent" && e.streamId === streamId),
    );
    // Proof of concurrency: the stream answered while main is still mid-turn.
    expect(rig.ledger.events(sessionId).some((e) => e.kind === "message.agent" && e.streamId === undefined)).toBe(
      false,
    );

    release();
    await until(() =>
      rig.ledger.events(sessionId).some((e) => e.kind === "message.agent" && e.streamId === undefined),
    );
  });

  test("merging a busy stream is refused with 409; honest queue positions on a busy stream", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const provider = new GateProvider(
      [FakeProvider.text("slow stream reply"), FakeProvider.text("queued reply")],
      new Map([[0, gate]]),
    );
    const rig = await makeRig(provider);
    const as = api(rig.url, rig.server.ownerToken);
    const { sessionId } = (await (await as.post("/session")).json()) as { sessionId: string };
    const { streamId } = (await (await as.post(`/session/${sessionId}/branch`, { task: "slow work" })).json()) as {
      streamId: string;
    };

    await as.post(`/session/${sessionId}/stream/${streamId}/message`, { text: "slow one" });
    await new Promise((r) => setTimeout(r, 30));

    // A second message queues with a real position, not a fake spinner.
    const ack = (await (
      await as.post(`/session/${sessionId}/stream/${streamId}/message`, { text: "second" })
    ).json()) as { queued?: boolean; position?: number };
    expect(ack.queued).toBe(true);
    expect(ack.position).toBe(1);

    // Merge mid-turn is refused — a merge must describe FINISHED work.
    const mergeRes = await as.post(`/session/${sessionId}/stream/${streamId}/merge`);
    expect(mergeRes.status).toBe(409);

    release();
    await until(
      () =>
        rig.ledger.events(sessionId).filter((e) => e.kind === "message.agent" && e.streamId === streamId).length >=
        2,
      5000,
    );
    expect((await as.post(`/session/${sessionId}/stream/${streamId}/merge`)).status).toBe(200);
  });

  test("the stream's agent merges itself: merge_stream tool → branch.merged with the agent's summary", async () => {
    const rig = await makeRig(
      new FakeProvider([
        FakeProvider.toolCall("c1", "merge_stream", { summary: "tightened rate limits in auth" }),
        FakeProvider.text("Merged back — you're all set."),
      ]),
    );
    const as = api(rig.url, rig.server.ownerToken);
    const { sessionId } = (await (await as.post("/session")).json()) as { sessionId: string };
    const { streamId } = (await (
      await as.post(`/session/${sessionId}/branch`, { task: "tighten rate limits" })
    ).json()) as { streamId: string };

    // The user just talks — no /merge anywhere.
    await as.post(`/session/${sessionId}/stream/${streamId}/message`, { text: "looks good, merge it" });
    await until(() => rig.ledger.events(sessionId).some((e) => e.kind === "branch.merged"));

    const merged = rig.ledger.events(sessionId).find((e) => e.kind === "branch.merged")!;
    const p = merged.payload as { by: string; summary: string; mergeOk: boolean };
    expect(p.summary).toBe("tightened rate limits in auth"); // the AGENT's summary, not a heuristic
    expect(p.mergeOk).toBe(true);
    expect(p.by).toBe("alice");
    // branch.merged is a MAIN-line event even though a stream turn produced it.
    expect(merged.streamId).toBeUndefined();

    // The tool told the agent what happened, and the stream is closed.
    const toolResult = rig.ledger
      .events(sessionId)
      .find((e) => e.kind === "tool.result" && e.streamId === streamId)!;
    expect((toolResult.payload as { output: string }).output).toContain("merged into the main workspace");
    const info = (await (await as.get(`/session/${sessionId}`)).json()) as { streams: unknown[] };
    expect(info.streams).toHaveLength(0);
    expect((await as.post(`/session/${sessionId}/stream/${streamId}/message`, { text: "more?" })).status).toBe(404);

    // The agent's stream brief was actually in its system prompt.
    const streamReq = rig.fake.requests[0]!;
    expect(streamReq.system).toContain("parallel stream");
    expect(streamReq.system).toContain("merge_stream");
  });

  test("a conflicted agent merge keeps the stream alive; the agent retries and lands it", async () => {
    const rig = await makeRig(
      new FakeProvider([
        FakeProvider.toolCall("c1", "merge_stream", { summary: "risky refactor round 1" }),
        FakeProvider.toolCall("c2", "merge_stream", { summary: "risky refactor, conflicts resolved" }),
        FakeProvider.text("Had conflicts, fixed them, merged."),
      ]),
      {
        mergeResults: [
          { ok: false, output: "CONFLICT (content): auth.ts" },
          { ok: true, output: "merged clean" },
        ],
      },
    );
    const as = api(rig.url, rig.server.ownerToken);
    const { sessionId } = (await (await as.post("/session")).json()) as { sessionId: string };
    const { streamId } = (await (
      await as.post(`/session/${sessionId}/branch`, { task: "risky refactor" })
    ).json()) as { streamId: string };

    await as.post(`/session/${sessionId}/stream/${streamId}/message`, { text: "merge when ready" });
    await until(
      () =>
        rig.ledger
          .events(sessionId)
          .filter((e) => e.kind === "branch.merged")
          .some((e) => (e.payload as { mergeOk: boolean }).mergeOk),
      5000,
    );

    // The failed attempt is honest history; the retry landed; both on the main line.
    const merges = rig.ledger.events(sessionId).filter((e) => e.kind === "branch.merged");
    expect(merges.map((e) => (e.payload as { mergeOk: boolean }).mergeOk)).toEqual([false, true]);
    // The agent SAW the conflict in its tool result — that's what let it retry.
    const results = rig.ledger
      .events(sessionId)
      .filter((e) => e.kind === "tool.result" && e.streamId === streamId)
      .map((e) => (e.payload as { output: string }).output);
    expect(results[0]).toContain("CONFLICT");
    expect(results[0]).toContain("call merge_stream again");
    expect(results[1]).toContain("merged into the main workspace");
    // Closed only after the successful attempt.
    const info = (await (await as.get(`/session/${sessionId}`)).json()) as { streams: unknown[] };
    expect(info.streams).toHaveLength(0);
  });

  test("viewers cannot branch, message streams, or merge", async () => {
    const rig = await makeRig(new FakeProvider([]));
    const as = api(rig.url, rig.server.ownerToken);
    const { sessionId } = (await (await as.post("/session")).json()) as { sessionId: string };
    const invite = (await (await as.post(`/session/${sessionId}/invite`, { role: "viewer" })).json()) as {
      token: string;
    };
    const vera = (await (
      await fetch(`${rig.url}/join/${invite.token}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "vera" }),
      })
    ).json()) as { token: string };
    const asVera = api(rig.url, vera.token);
    expect((await asVera.post(`/session/${sessionId}/branch`, { task: "sneaky" })).status).toBe(403);
    expect((await asVera.post(`/session/${sessionId}/stream/st_x/message`, { text: "hi" })).status).toBe(403);
    expect((await asVera.post(`/session/${sessionId}/stream/st_x/merge`)).status).toBe(403);
  });

  // #139: the conversation header shows the git branch each chat's agent works on.
  test("session info reports the main chat's and each stream's branch, read fresh on every request", async () => {
    let mainBranch: string | null = "dev";
    const asked: Array<string | undefined> = [];
    const rig = await makeRig(new FakeProvider([]), {
      createWs: true,
      workspaceBranch: (_sid, dir) => {
        asked.push(dir);
        return dir ? "sa/" + dir.slice(dir.lastIndexOf("wt-") + 3) : mainBranch;
      },
    });
    const as = api(rig.url, rig.server.ownerToken);
    const { sessionId } = (await (await as.post("/session")).json()) as { sessionId: string };
    const { streamId } = (await (await as.post(`/session/${sessionId}/branch`, { task: "refactor auth" })).json()) as {
      streamId: string;
    };
    type Info = { branch?: string | null; streams: Array<{ streamId: string; branch?: string | null }> };
    const info = async () => (await (await as.get(`/session/${sessionId}`)).json()) as Info;

    const first = await info();
    expect(first.branch).toBe("dev");
    expect(first.streams).toEqual([expect.objectContaining({ streamId, branch: `sa/${streamId}` })]);
    // The stream is asked about its own worktree, the main chat about the session's workspace.
    expect(asked).toEqual([undefined, rig.madeWorkspaces[0]!.dirGiven]);

    mainBranch = "feature/pill";
    expect((await info()).branch).toBe("feature/pill");
    mainBranch = null; // not a repository
    const plain = await info();
    expect(plain.branch).toBeNull();
    expect(Object.hasOwn(plain, "branch")).toBe(true);
  });

  test("a stream without its own worktree reports the session's branch; a failed read reports none", async () => {
    let fail = false;
    const rig = await makeRig(new FakeProvider([]), {
      workspaceBranch: (_sid, dir) => {
        if (fail) throw new Error("EACCES");
        return dir ? "unexpected" : "dev";
      },
    });
    const as = api(rig.url, rig.server.ownerToken);
    const { sessionId } = (await (await as.post("/session")).json()) as { sessionId: string };
    await as.post(`/session/${sessionId}/branch`, { task: "shared workspace" });
    const shared = (await (await as.get(`/session/${sessionId}`)).json()) as {
      branch?: string | null; streams: Array<{ branch?: string | null }>;
    };
    expect(shared.branch).toBe("dev");
    expect(shared.streams[0]!.branch).toBe("dev");

    fail = true;
    const res = await as.get(`/session/${sessionId}`);
    expect(res.status).toBe(200);
    const failed = (await res.json()) as { branch?: string | null; streams: Array<{ branch?: string | null }> };
    expect(failed.branch).toBeNull();
    expect(failed.streams[0]!.branch).toBeNull();
  });

  test("a host wired without workspaceBranch sends no branch fields, as before", async () => {
    const rig = await makeRig(new FakeProvider([]), { createWs: true });
    const as = api(rig.url, rig.server.ownerToken);
    const { sessionId } = (await (await as.post("/session")).json()) as { sessionId: string };
    await as.post(`/session/${sessionId}/branch`, { task: "older wiring" });
    const info = (await (await as.get(`/session/${sessionId}`)).json()) as Record<string, unknown> & {
      streams: Array<Record<string, unknown>>;
    };
    expect(Object.hasOwn(info, "branch")).toBe(false);
    expect(Object.hasOwn(info.streams[0]!, "branch")).toBe(false);
  });
});

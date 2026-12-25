import { describe, test, expect } from "bun:test";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Account,
  Adapter,
  AgentLoop,
  AutoEngine,
  CapabilityBroker,
  ENGINE_CUT,
  EngineCut,
  Ledger,
  LocalWorkspace,
  WorkspaceManager,
  candidates,
  checkpoint,
  tokensOf,
  type Limits,
  type Pool,
  type Routing,
  type Attempt,
  type ToolDef,
  TURN_LABEL,
} from "../src";
import { speaking } from "./speaking";

const user = { kind: "user", id: "u" } as const;
const accounts: Account[] = [
  { name: "alpha", provider: "claude", tags: ["work"] },
  { name: "beta", provider: "claude", tags: ["home"] },
  { name: "codex", provider: "codex", tags: ["work"] },
];
function setup(run: Adapter["run"], route: Routing = { preferred: "claude" }, tools: ToolDef[] = [], wrap = speaking) {
  const ledger = new Ledger(),
    id = ledger.createSession();
  const state = new Map<string, Limits>();
  const pool: Pool = {
    accounts: async () => accounts,
    limits: (key) => state.get(key),
    record: (key, v) => {
      state.set(key, v);
    },
  };
  const attempts: Attempt[] = [];
  const adapter: Adapter = {
    async run(input) {
      attempts.push(input);
      return run(input);
    },
  };
  const engine = new AutoEngine({
    owner: "u",
    pool,
    route,
    adapters: { claude: wrap(adapter), codex: wrap(adapter) },
    cwd: "/tmp",
  });
  const loop = new AgentLoop({
    provider: engine,
    ledger,
    sessionId: id,
    tools,
    agent: { kind: "agent", id: "runner" },
    broker: new CapabilityBroker(),
    workspaces: new WorkspaceManager("none", async () => new LocalWorkspace("/tmp")),
  });
  return { ledger, id, state, pool, attempts, loop, engine };
}
const ok = { outcome: "end", session: "native" } as const;
describe("Auto subscriptions", () => {
  test("provider priority, sticky sessions, tag intersection, reset and exact pins", () => {
    const { state, pool } = setup(async () => ok);
    const choose = (route: Routing, last?: string) =>
      candidates(accounts, pool, route, last, 500).map((a) => a.name);
    state.set("alpha", { used: 98, resetsAt: 700 });
    expect(choose({ preferred: "claude" })).toEqual(["beta", "alpha", "codex"]);
    expect(choose({ preferred: "claude" }, "alpha")[0]).toBe("alpha");
    expect(choose({ preferred: "codex" }, "alpha")[0]).toBe("codex");
    expect(choose({ preferred: "claude", tags: ["work"] })).toEqual(["alpha", "codex"]);
    expect(choose({ preferred: "claude", tags: ["work", "home"] })).toEqual([]);
    state.set("beta", { used: 100, resetsAt: 700 });
    expect(choose({ preferred: "claude", pin: "beta" })).toEqual([]);
    state.set("beta", { used: 100, resetsAt: 499 });
    expect(choose({ preferred: "claude", only: "claude" })).toEqual(["beta", "alpha"]);
  });
  test("uses every eligible Claude first, prepares at 90%, moves once, preserves completed effects", async () => {
    let writes = 0;
    const { loop, attempts, ledger, id, state } = setup(
      async (t) => {
        if (t.account.name === "alpha") {
          await t.call({ tool: "edit", input: { path: "hello.ts" }, id: "once" });
          t.quota({ used: 92, resetsAt: Date.now() + 100000 });
          expect(ledger.events(id).some((e) => e.kind === "ext.engine.checkpoint")).toBeTrue();
        }
        if (t.account.provider === "claude") return { outcome: "limit" };
        expect(t.prompt).toContain("hello.ts");
        expect(t.prompt).toContain("already edited");
        expect(t.prompt).toContain("preserve ABC");
        expect(t.resume).toBeUndefined();
        t.text("finished");
        return ok;
      },
      undefined,
      [
        {
          spec: { name: "edit", inputSchema: {}, description: "" },
          grounded: false,
          capability: () => null,
          run: async () => {
            writes++;
            return "already edited";
          },
        },
      ],
    );
    expect((await loop.runTurn(user, "preserve ABC")).text).toBe("finished");
    expect(writes).toBe(1);
    expect(attempts.map((t) => t.account.name)).toEqual(["alpha", "beta", "codex"]);
    expect(state.get("alpha")?.used).toBe(100);
    expect(ledger.events(id).filter((e) => e.kind === "turn.completed")).toHaveLength(1);
    expect(ledger.events(id).filter((e) => e.kind === "message.user")).toHaveLength(1);
  });
  for (const preferred of ["codex", "claude"] as const) {
    test(preferred + " owns compaction across turns and queued follow-ups", async () => {
      const contexts = [80, 95, 100, 18];
      const { loop, attempts, ledger, id } = setup(async (t) => {
        t.model?.("working-model", "selected");
        const context = contexts[attempts.length - 1]!;
        t.usage({ inputTokens: context, cachedInputTokens: 0, outputTokens: 1, context, window: 100 });
        if (attempts.length === 2) loop.steer(user, "correction");
        return ok;
      }, { preferred });
      await loop.runTurn(user, "first");
      await loop.runTurn(user, "second");
      await loop.runTurn(user, "after native compaction");
      expect(attempts.map((t) => t.resume)).toEqual([undefined, "native", "native", "native"]);
      expect(attempts.slice(1).every((t) => t.resumeModel === "working-model")).toBeTrue();
      expect(attempts.every((t) => t.account.provider === preferred)).toBeTrue();
      expect(attempts.map((t) => JSON.parse(t.prompt)[2])).toEqual([
        "first", "second", "correction", "after native compaction",
      ]);
      const events = ledger.events(id);
      expect(events.filter((e) => e.kind === "ext.engine.usage").map((e) => (e.payload as { context: number }).context))
        .toEqual(contexts);
      expect(events.some((e) => e.kind === "session.compacted" || e.kind === "ext.engine.checkpoint")).toBeFalse();
    });
    test(preferred + " reports context overflow once and keeps the native session", async () => {
      const { loop, attempts, ledger, id } = setup(async () => {
        if (attempts.length === 1) return { outcome: "context", session: "existing" };
        if (attempts.length === 2) return { outcome: "context" };
        return ok;
      }, { preferred });
      await expect(loop.runTurn(user, "large input")).rejects.toThrow("context");
      expect(attempts).toHaveLength(1);
      await expect(loop.runTurn(user, "another input")).rejects.toThrow("context");
      expect(loop.running).toBeFalse();
      await loop.runTurn(user, "shorter request");
      expect(attempts.map((t) => t.resume)).toEqual([undefined, "existing", "existing"]);
      expect(ledger.events(id).some((e) => e.kind === "session.compacted")).toBeFalse();
    });
  }
  test("interrupt and subsequent failed starts preserve the last native conversation", async () => {
    const {loop, attempts, ledger, id} = setup(async () => attempts.length === 1
      ? {outcome:"aborted",session:"existing"} : ok, {preferred:"codex"});
    await loop.runTurn(user, "interrupted");
    const author = {kind:"system",id:"loxomi"} as const;
    for (let i=0; i<2; i++) {
      ledger.append(id, {kind:"session.compacted", author, payload:{reason:"session change"}});
      ledger.append(id, {kind:"ext.engine.started", author, payload:{account:"codex",provider:"codex"}});
      ledger.append(id, {kind:"turn.completed", author, payload:{stopReason:"error"}});
    }
    await loop.runTurn(user, "next");
    expect(attempts[1]?.resume).toBe("existing");
    expect(attempts[1]?.prompt).not.toContain("handoff");
  });

  test("a quota warning prepares for failover without rotating a healthy session", async () => {
    const { loop, attempts, ledger, id } = setup(async (t) => {
      t.quota({ used: 95 });
      return ok;
    });
    await loop.runTurn(user, "first");
    await loop.runTurn(user, "second");
    expect(attempts.map((t) => t.account.name)).toEqual(["alpha", "alpha"]);
    expect(attempts[1]!.resume).toBe("native");
    expect(ledger.events(id).some((e) => e.kind === "ext.engine.checkpoint")).toBeTrue();
    expect(ledger.events(id).some((e) => e.kind === "session.compacted")).toBeFalse();
  });
  test("no secret borrowing or fallback on arbitrary failures", async () => {
    const { loop, attempts } = setup(async () => {
      throw Error("transport failed");
    });
    await expect(loop.runTurn({ kind: "user", id: "guest" }, "hi")).rejects.toThrow("requester");
    await expect(loop.runTurn({ kind: "agent", id: "impostor" }, "hi")).rejects.toThrow("requester");
    expect(attempts).toHaveLength(0);
    await expect(loop.runTurn(user, "hi")).rejects.toThrow("transport failed");
    expect(attempts).toHaveLength(1);
  });
  test("all limited is bounded and pin cannot spill", async () => {
    const { loop, attempts } = setup(async () => ({ outcome: "limit" }), { preferred: "codex", pin: "beta" });
    await expect(loop.runTurn(user, "hello")).rejects.toThrow("Your Claude plan is used up.");
    expect(attempts).toHaveLength(1);
    await expect(loop.runTurn(user, "again")).rejects.toThrow("Your Claude plan is used up.");
    expect(attempts).toHaveLength(1);
  });
  test("Codex first, then Claude after a rejected login", async () => {
    const { loop, attempts } = setup(async (t) => (t.account.provider === "codex" ? { outcome: "auth" } : ok), {
      preferred: "codex",
    });
    await loop.runTurn(user, "hello");
    expect(attempts.map((t) => t.account.name)).toEqual(["codex", "alpha"]);
  });
  for (const preferred of ["claude", "codex"] as const) {
    for (const accepted of [false, true]) {
      test(preferred + " preserves structured output and delivers each correction once, ack=" + accepted, async () => {
        const size = preferred === "claude" ? 9596 : 14924;
        const original = JSON.stringify({ data: "x".repeat(size - 11) });
        expect(original.length).toBe(size);
        const { loop, attempts, ledger, id } = setup(async (turn) => {
          if (attempts.length !== 1) return ok;
          loop.steer(user, "first");
          const raw = await turn.call({ id: "structured", tool: "lookup", input: {} });
          expect(raw).toBe(original);
          expect(JSON.parse(raw)).toEqual(JSON.parse(original));
          const batch = turn.previewSteering!()!;
          expect(batch.text).toContain("first");
          loop.steer(user, "second");
          if (accepted) { batch.accept(); batch.accept(); }
          return ok;
        }, { preferred }, [{
          spec: { name: "lookup", inputSchema: {}, description: "" }, grounded: false,
          capability: () => null, run: async () => original,
        }]);
        await loop.runTurn(user, "start");
        expect(attempts).toHaveLength(2);
        expect(attempts[1]!.prompt.split("\n").map(s => JSON.parse(s)[2])).toEqual(accepted ? ["second"] : ["first", "second"]);
        expect(ledger.events(id).filter(e => e.kind === "message.user").map(e => e.payload)).toEqual(["start", "first", "second"]);
      });
    }
  }
  test("session recovery, steering at an idle boundary, and abort", async () => {
    const { loop, attempts } = setup(async (t) => {
      if (attempts.length === 1) loop.steer(user, "new instructions");
      if (attempts.length === 3) return { outcome: "resume" };
      if (attempts.length === 5) loop.abort();
      return ok;
    });
    await loop.runTurn(user, "hello");
    expect(attempts[1]?.prompt).toContain("new instructions");
    await loop.runTurn(user, "lost session");
    expect(attempts[3]?.resume).toBeUndefined();
    expect(attempts[3]?.prompt).toContain("lost session");
    expect((await loop.runTurn(user, "stop")).stopReason).toBe("aborted");
    expect(attempts).toHaveLength(5);
  });
  test("bounded checkpoint preserves goals, pending work, and latest errors without thoughts or nested compaction", () => {
    const ledger = new Ledger(),
      id = ledger.createSession();
    const append = (kind: Parameters<Ledger["append"]>[1]["kind"], payload: unknown) =>
      ledger.append(id, { kind, payload, author: user });
    append("message.user", "always keep 345");
    append("message.thinking", "never copy");
    append("session.compacted", { summary: "stale", cutEventId: "n/a" });
    for (let i = 0; i < 75; i++) append("message.agent", "f".repeat(8000));
    append("tool.call", { tool: "write", input: { path: "test.ts" }, callId: "1" });
    append("tool.result", { output: "x".repeat(50000) + "end error", callId: "1" });
    append("tool.call", { tool: "edit", input: { path: "open.ts" }, callId: "2" });
    append("message.user", "new goal");
    const summary = checkpoint(ledger.events(id));
    for (const text of ["always keep 345", "test.ts", "end error", "open.ts", "new goal"])
      expect(summary).toContain(text);
    expect(summary).not.toContain("never copy");
    expect(summary).not.toContain("stale");
    expect(summary.length).toBeLessThan(38000);
  });
});

describe("a turn without any model output", () => {
  const raw = (adapter: Adapter) => adapter;
  test("runs once more in a fresh native session, and the message is answered once", async () => {
    const { loop, attempts, ledger, id } = setup(async (t) => {
      if (attempts.length === 2) return ok; // the resumed session closes at once
      t.text("answer " + attempts.length);
      return { outcome: "end", session: attempts.length === 1 ? "native" : "fresh" };
    }, undefined, [], raw);
    await loop.runTurn(user, "first");
    const result = await loop.runTurn(user, "do the second thing");
    expect(result).toMatchObject({ text: "answer 3", stopReason: "end" });
    expect(attempts.map((t) => t.resume)).toEqual([undefined, "native", undefined]);
    expect(attempts[2]!.account.name).toBe(attempts[1]!.account.name);
    expect(attempts[2]!.prompt).toContain("do the second thing");
    expect(attempts[2]!.prompt).toContain("answer 1");
    const events = ledger.events(id);
    expect(events.filter((e) => e.kind === "message.user").map((e) => e.payload)).toEqual(["first", "do the second thing"]);
    expect(events.filter((e) => e.kind === "turn.completed")).toHaveLength(2);
    expect(events.filter((e) => e.kind === "ext.engine.started").map((e) => (e.payload as { reason: string }).reason))
      .toEqual(["selection", "selection", "no model output"]);
    await loop.runTurn(user, "third");
    expect(attempts[3]!.resume).toBe("fresh");
  });
  test("fails with its reason after one retry, and the next message starts a fresh session", async () => {
    const { loop, attempts } = setup(async (t) => {
      if (attempts.length > 3) t.text("back");
      return ok;
    }, undefined, [], raw);
    attempts.push({} as Attempt); // so the numbers below count from the second turn on
    await expect(loop.runTurn(user, "hello")).rejects.toMatchObject({ code: "no_output", message: expect.stringContaining("no output") });
    expect(attempts).toHaveLength(3);
    expect((await loop.runTurn(user, "hello again")).text).toBe("back");
    expect(attempts).toHaveLength(4);
    expect(attempts[3]!.resume).toBeUndefined();
  });
  const work: Record<string, (t: Attempt) => unknown> = {
    "an LM tool call": (t) => t.call({ id: "c", tool: "note", input: {} }),
    "one of the CLI's own tools": (t) => t.nativeTools!.trace("c", "claude.Bash", "started", "Send the mail"),
    "a reply": (t) => t.text("done"),
    "output tokens and nothing else": (t) => t.usage({ context: 9, window: 100, inputTokens: 9, outputTokens: 1, cachedInputTokens: 0 }),
  };
  for (const [name, act] of Object.entries(work))
    test("is never assumed after " + name + ": that turn runs once", async () => {
      const { engine, attempts, ledger, id } = setup(async (t) => { await act(t); return ok; }, undefined, [], raw);
      ledger.append(id, { kind: "message.user", author: user, payload: "send the mail" });
      const result = await engine.run({
        ledger, sessionId: id, author: user, agent: { kind: "agent", id: "runner" }, instructions: [], tools: [],
        nativeTools: { confirm: async () => false, trace() {} },
        call: async () => "sent", steering: () => [], signal: new AbortController().signal,
      });
      expect(result.stopReason).toBe("end");
      expect(attempts).toHaveLength(1);
    });
});
test("each turn hands on what is counted of its native session, also one that fails, and a failed turn keeps its tokens", async () => {
  const tokens = (n: number) => ({ inputTokens: n * 10, outputTokens: n, cachedInputTokens: 0 });
  // What each turn uses, and what the session has used with it.
  const turns: [used: number, session: number][] = [[5, 5], [7, 12], [4, 16], [1, 17]];
  const { loop, attempts, ledger, id } = setup(async (t) => {
    const [used, session] = turns[attempts.length - 1]!;
    t.usage({ ...tokens(used), context: 1, window: 9, counted: { ...tokens(session), session: "native" } });
    if (attempts.length === 2) throw new Error("It broke");
    if (attempts.length === 3) loop.steer(user, "and this");
    return ok;
  });
  expect((await loop.runTurn(user, "one")).usage).toEqual(tokens(5));
  const error = await loop.runTurn(user, "two").catch((e) => e);
  expect(error.message).toBe("It broke");
  expect(tokensOf(error)).toEqual(tokens(7));
  // The third turn has two attempts, because a message came in.
  expect((await loop.runTurn(user, "three")).usage).toEqual(tokens(5));
  expect(attempts.map((t) => t.resume)).toEqual([undefined, "native", "native", "native"]);
  expect(attempts.map((t) => t.counted?.outputTokens)).toEqual([undefined, 5, 12, 16]);
  expect(ledger.events(id).filter((e) => e.kind === "turn.completed").map((e) => (e.payload as { usage: unknown }).usage)).toEqual([tokens(5), tokens(5)]);
});
test("a turn that no account can finish keeps the tokens of each one it tried", async () => {
  const { loop } = setup(async (t) => { t.usage({ inputTokens: 10, outputTokens: 1, cachedInputTokens: 0, context: 1, window: 9 }); return { outcome: "limit" }; });
  expect(tokensOf(await loop.runTurn(user, "go").catch((e) => e))).toEqual({ inputTokens: 30, outputTokens: 3, cachedInputTokens: 0 });
});
test("sender checks precede ledger writes and also guard steering", async () => {
  const { loop, ledger, id } = setup(async () => ok);
  const guest = { kind: "user", id: "viewer" } as const;
  expect(() => loop.steer(guest, "spend somebody else's quota")).toThrow();
  await expect(loop.runTurn(guest, "spend somebody else's quota")).rejects.toThrow();
  expect(ledger.events(id)).toHaveLength(0);
});
test("each delegated job has its own conversation, reopening one continues it, and chat keeps the main one", async () => {
  let next = 0;
  const { loop, attempts } = setup(async (t) => ({ outcome: "end", session: t.resume ?? "native-" + ++next }));
  const engineTurn = async (job: number | null, text: string) => {
    if (job === null) await loop.runTurn(user, text);
    else await loop.runTurn(user, text, { wake: { eventId: "factory:" + attempts.length, task: job, revision: 1, reason: "assigned", thread: job } });
    return attempts.at(-1)!;
  };
  expect((await engineTurn(null, "Keep the blue theme")).resume).toBeUndefined();
  const first = await engineTurn(7, "job");
  expect(first.resume).toBeUndefined();
  // Nothing from the chat or another job reaches a new job.
  expect(first.prompt).not.toContain("blue theme");
  expect(first.prompt).not.toContain("Loxomi handoff");
  expect((await engineTurn(8, "job")).resume).toBeUndefined();
  expect((await engineTurn(7, "job")).resume).toBe("native-2");
  const chat = await engineTurn(null, "How did it go?");
  expect(chat.resume).toBe("native-1");
  expect(chat.prompt).toContain("Queue tasks #7, #8 in their own conversations");
  const again = await engineTurn(null, "Thanks");
  expect(again.resume).toBe("native-1");
  expect(again.prompt).not.toContain("in their own conversations");
});
test("a job that moves to another account hands over only its own history, also after a host crash", async () => {
  let limited = false;
  const { loop, attempts, ledger, id } = setup(async (t) => {
    if (limited && t.account.name === "alpha") return { outcome: "limit" };
    t.text("worked on " + t.account.name);
    return { outcome: "end", session: "s" + attempts.length };
  });
  const wake = (job: number) => ({ wake: { eventId: "factory:" + job, task: job, revision: 1, reason: "assigned", thread: job } });
  await loop.runTurn(user, "Remember the secret garden");
  // The host stopped in the middle of job 7.
  ledger.append(id, { kind: "ext.queue.wake", author: { kind: "system", id: "loxomi" }, payload: wake(7).wake, internal: true });
  await loop.runTurn(user, "job", wake(8));
  expect(attempts.at(-1)!.prompt).not.toContain("Loxomi handoff");
  limited = true;
  await loop.runTurn(user, "job", wake(8));
  const moved = attempts.at(-1)!;
  expect(moved.account.name).toBe("beta");
  expect(moved.prompt).toContain("Loxomi handoff");
  expect(moved.prompt).toContain('"task":8');
  expect(moved.prompt).not.toContain("secret garden");
  expect(moved.prompt).not.toContain('"task":7');
});
test("a turn whose host was killed goes on in the native session it had begun, and a stale one is never used", async () => {
  let session = "native-1", killed = true;
  const { loop, ledger, id, attempts } = setup(async (turn) => {
    turn.nativeSession?.(session);
    turn.nativeSession?.(session);
    // The host dies here: nothing closes the turn on the ledger.
    if (killed) return new Promise<never>(() => {});
    return { outcome: "end", session };
  });
  void loop.runTurn(user, "long work");
  while (!ledger.events(id).some((e) => e.kind === "ext.engine.session")) await Bun.sleep(1);
  expect(ledger.events(id).filter((e) => e.kind === "ext.engine.session")).toHaveLength(1);
  expect(ledger.events(id).some((e) => e.kind === "ext.engine.saved")).toBe(false);
  killed = false;
  const next = setup(async (turn) => { attempts.push(turn); turn.nativeSession?.(session); return { outcome: "end", session }; });
  const after = new AgentLoop({ provider: next.engine, ledger, sessionId: id, tools: [], agent: { kind: "agent", id: "runner" },
    broker: new CapabilityBroker(), workspaces: new WorkspaceManager("none", async () => new LocalWorkspace("/tmp")) });
  await after.runTurn(user, "go on");
  expect(attempts.at(-1)!.resume).toBe("native-1");
  // A turn that ended is bound by what it saved, never by what it only began.
  session = "native-2";
  await after.runTurn(user, "more");
  await after.runTurn(user, "and more");
  expect(attempts.slice(-2).map((t) => t.resume)).toEqual(["native-1", "native-2"]);
});

test("a turn whose CLI ended early goes on in the native session it had begun, once", async () => {
  let cut = true;
  const how = { by: "other", exitCode: null, signal: "SIGKILL" } as const;
  const { loop, ledger, id, attempts } = setup(async (turn) => {
    turn.nativeSession?.("native-" + attempts.length);
    if (cut) throw new EngineCut("The CLI ended.", how);
    return { outcome: "end", session: "native-" + attempts.length };
  });
  const failing = () => expect(loop.runTurn(user, "long work")).rejects.toThrow("The CLI ended.");
  await failing();
  expect(ledger.events(id).filter((e) => e.kind === ENGINE_CUT).map((e) => e.payload)).toEqual([{ provider: "claude", ...how }]);
  ledger.append(id, { kind: "turn.completed", author: { kind: "agent", id: "main" }, payload: { stopReason: "error" } }); // as the server does
  await failing();
  ledger.append(id, { kind: "turn.completed", author: { kind: "agent", id: "main" }, payload: { stopReason: "error" } });
  // Cut off twice in a row, the session itself may be the reason.
  cut = false;
  await loop.runTurn(user, "go on");
  expect(attempts.map((t) => t.resume)).toEqual([undefined, "native-1", undefined]);
  expect(attempts[2]!.prompt).toContain("long work");
});

test("a missing native session can recover verbatim instructions omitted from the handoff", async () => {
  let old = "";
  const { loop, attempts } = setup(async (t) => {
    if (attempts.length === 2) return { outcome: "resume" };
    if (attempts.length === 3) {
      const matches = JSON.parse(
        await t.call({ id: "lookup", tool: "recall_session", input: { search: "jade" } }),
      );
      expect(matches).toHaveLength(1);
      old = await t.call({ id: "read", tool: "recall_session", input: { id: matches[0].id, offset: 9000 } });
    }
    return ok;
  });
  await loop.runTurn(user, ".".repeat(9000) + "jade" + "x".repeat(9000));
  await loop.runTurn(user, "continue");
  expect(attempts[2]!.prompt).toContain("Loxomi handoff");
  expect(attempts[2]!.prompt).not.toContain("jade");
  expect(old.startsWith("jade")).toBeTrue();
});
test("aborting a parked confirmation never starts the command or switches subscriptions", async () => {
  const owner = { kind: "user", id: "u" } as const;
  let executions = 0;
  const { engine, ledger, id, attempts } = setup(async (t) => {
    await t.call({ tool: "bash", input: { command: "demo" }, id: "id" });
    return ok;
  });
  const broker = new CapabilityBroker();
  const loop = new AgentLoop({
    provider: engine,
    ledger,
    sessionId: id,
    owner,
    broker,
    agent: { kind: "agent", id: "main" },
    gate: () => "ask",
    tools: [
      {
        spec: { name: "bash", description: "", inputSchema: {} },
        grounded: false,
        capability: () => null,
        run: async () => {
          executions++;
          return "executed";
        },
      },
    ],
    workspaces: new WorkspaceManager("none", async () => {
      throw Error();
    }),
    onApprovalNeeded: async () => {
      queueMicrotask(() => loop.abort());
      return new Promise(() => {});
    },
  });
  expect((await loop.runTurn(user, "do task")).stopReason).toBe("aborted");
  expect(broker.pendingFor(owner)).toHaveLength(0);
  expect(executions).toBe(0);
  expect(attempts.length).toBe(1);
});

test("large outputs remain pageable across a provider switch without re-executing the tool", async () => {
  let calls = 0;
  const original = "a".repeat(13000) + "proof" + "z".repeat(26000);
  let ref = "";
  const { loop } = setup(
    async (t) => {
      if (t.account.provider === "claude") {
        const result = await t.call({ id: "big", tool: "read", input: { path: "long.txt" } });
        expect(result.length).toBeLessThan(24000);
        expect(result).not.toContain("proof");
        ref = result.match(/with id (\S+)/)?.[1] ?? "";
        expect(ref).toBeTruthy();
        return { outcome: "limit" };
      }
      const page = await t.call({ id: "fetch", tool: "recall_session", input: { id: ref, offset: 12000 } });
      expect(page).toContain("proof");
      expect(page.length).toBe(8000);
      return ok;
    },
    { preferred: "claude", tags: ["work"] },
    [
      {
        spec: { name: "read", description: "", inputSchema: {} },
        grounded: false,
        capability: () => null,
        run: async () => {
          calls++;
          return original;
        },
      },
    ],
  );
  await loop.runTurn(user, "inspect a long file");
  expect(calls).toBe(1);
});

// Event 388: a Codex thread registers its dynamic tools at thread/start only
// (thread/resume carries none), so a thread saved before a host upgrade never
// sees tools added later. A changed tool list starts a fresh native session
// with the ledger handoff; Claude, which rebuilds its bridge, keeps resuming.
describe("tool list changes across a restart", () => {
  const tool = (name: string): ToolDef => ({
    spec: { name, description: name, inputSchema: { type: "object", properties: {} } },
    grounded: false,
    capability: () => null,
    run: async () => name + " ran",
  });
  const before = [tool("factory_send"), tool("factory_inbox")];
  const after = [...before, tool("factory_tasks"), tool("factory_task")];
  function restartable(preferred: "codex" | "claude") {
    const ledger = new Ledger(), id = ledger.createSession();
    const attempts: Attempt[] = [];
    const pool: Pool = { accounts: async () => accounts, limits: () => undefined, record: () => {} };
    const loopWith = (tools: ToolDef[], run: Adapter["run"]) => new AgentLoop({
      provider: new AutoEngine({ owner: "u", pool, route: { preferred }, cwd: "/tmp",
        adapters: { claude: speaking({ run: (t) => (attempts.push(t), run(t)) }), codex: speaking({ run: (t) => (attempts.push(t), run(t)) }) } }),
      ledger, sessionId: id, tools, agent: { kind: "agent", id: "orchestrator" }, broker: new CapabilityBroker(),
      workspaces: new WorkspaceManager("none", async () => new LocalWorkspace("/tmp")),
    });
    return { ledger, id, attempts, loopWith };
  }
  test("a resumed Codex thread with a stale tool list is replaced, keeps its history, and uses the new task tools", async () => {
    const { attempts, loopWith } = restartable("codex");
    await loopWith(before, async () => ({ outcome: "end", session: "thread-1" })).runTurn(user, "EARLIER-CONTEXT plan the release");
    // Same tools: the thread resumes.
    await loopWith(before, async () => ({ outcome: "end", session: "thread-1" })).runTurn(user, "second");
    expect(attempts.map((t) => t.resume)).toEqual([undefined, "thread-1"]);
    // Host restart with the Queue tools added.
    let output = "";
    await loopWith(after, async (t) => {
      output = await t.call({ id: "c1", tool: "factory_task", input: {} });
      return { outcome: "end", session: "thread-2" };
    }).runTurn(user, "Task 7 revision 2 · message. Read the latest with factory_task.");
    const fresh = attempts[2]!;
    expect(fresh.resume).toBeUndefined();
    expect(fresh.tools.map((t) => t.name)).toEqual(expect.arrayContaining(["factory_tasks", "factory_task"]));
    expect(fresh.prompt).toContain("EARLIER-CONTEXT");
    expect(output).toBe("factory_task ran");
    // The new thread is saved with the new list and resumes from now on.
    await loopWith(after, async () => ({ outcome: "end", session: "thread-2" })).runTurn(user, "next");
    expect(attempts[3]!.resume).toBe("thread-2");
  });
  test("Claude keeps resuming its session; its tools are rebuilt on every run", async () => {
    const { attempts, loopWith } = restartable("claude");
    await loopWith(before, async () => ({ outcome: "end", session: "claude-1" })).runTurn(user, "first");
    await loopWith(after, async () => ({ outcome: "end", session: "claude-1" })).runTurn(user, "after restart");
    expect(attempts.map((t) => t.resume)).toEqual([undefined, "claude-1"]);
    expect(attempts[1]!.tools.map((t) => t.name)).toContain("factory_task");
  });
});

test("native benchmarks use the CLI's own coding tools, preserve Queue calls and isolate provider history", async () => {
  const ledger = new Ledger(), sessionId = ledger.createSession();
  const seen: Attempt[] = [];
  const adapter: Adapter = { async run(turn) { seen.push(turn); return ok; } };
  const account: Account = { name: "personal", provider: "codex", tags: [] };
  const run = (benchmark: boolean) => new AgentLoop({
    ledger, sessionId, owner: user, broker: new CapabilityBroker(), agent: { kind: "agent", id: "worker" },
    provider: new AutoEngine({
      owner: user.id, cwd: "/tmp", benchmark, route: { preferred: "codex" },
      pool: { accounts: async () => [account], limits: () => undefined, record() {} },
      adapters: { codex: speaking(adapter), claude: speaking(adapter) },
    }),
    nativeTools: () => true,
    workspaces: new WorkspaceManager("none", async () => { throw Error("unexpected LM execution"); }),
    tools: ["read", "ls", "write", "edit", "bash", "factory_task"].map(name => ({
      spec: { name, description: name, inputSchema: {} }, grounded: false, capability: () => null, run: async () => "ran",
    })),
  }).runTurn(user, "code");
  await run(false);
  await run(true);
  await run(true);
  await run(false);
  expect(seen.map(t => t.resume)).toEqual([undefined, undefined, "native", undefined]);
  expect(seen.map(t => !!t.nativeTools?.benchmark)).toEqual([false, true, true, false]);
  // The agent is named to its engine, the same in each turn, so its shells may stop what they started before (task 504).
  expect(seen.map(t => t.nativeTools?.job)).toEqual(Array(4).fill(sessionId));
  expect(seen[1]!.tools.map(t => t.name)).toEqual(["factory_task", "recall_session"]);
  account.provider = "claude";
  await run(true);
  expect(seen[4]!.nativeTools?.benchmark).toBe(true);
  expect(seen[4]!.tools.map(t => t.name)).toEqual(["factory_task", "recall_session"]);
  account.name = "sub-member";
  await run(true);
  expect(seen[5]!.nativeTools).toBeUndefined();
  expect(seen[5]!.tools.map(t => t.name)).toContain("edit");
  ledger.close();
});

test("native permission handling stays with personal coding turns and cannot leak through resume or a team account", async () => {
  const ledger = new Ledger(), sessionId = ledger.createSession();
  let native = true, coordinated = false, account = "personal";
  const seen: Attempt[] = [];
  let executed = 0, approvals = 0;
  const broker = new CapabilityBroker();
  const adapter: Adapter = { async run(t) {
    seen.push(t);
    if (t.nativeTools) {
      t.nativeTools.trace("command", "claude.Bash", "started");
      expect(await t.call({tool:"bash", input:{}, id:"duplicate"})).toStartWith("denied");
      expect(await t.nativeTools.confirm("claude.Bash", {preview:"git status"})).toBeTrue();
      t.nativeTools.trace("command", "claude.Bash", "completed");
    }
    return ok;
  } };
  const provider = new AutoEngine({ owner:user.id, cwd:"/tmp", route:{preferred:"claude"},
    pool:{accounts:async () => [{provider:"claude",name:account,tags:[]}],limits:()=>undefined,record(){}},
    adapters:{claude:speaking(adapter),codex:speaking(adapter)}, members:()=>true, accepts:()=>true });
  const loop = new AgentLoop({
    ledger, sessionId, broker, owner:user, agent:{kind:"agent",id:"worker"}, provider,
    workspaces:new WorkspaceManager("none",async () => { throw Error("unexpected LM execution"); }),
    nativeTools:()=>native, turnPolicy:()=>coordinated ? {allowed:new Set(["list_agents"]),instruction:"delegate"} : {instruction:"code"},
    tools:["bash","ls","read","edit","write","list_agents"].map(name=>({
      spec:{name,description:name,inputSchema:{}},grounded:false,capability:()=>null,run:async()=>{executed++;return "ran";}
    })),
    onApprovalNeeded:async id=>{
      approvals++;
      broker.resolve(id,user,"approved");
      return {resolution:"approved",resolvedBy:user};
    },
  });
  expect((await loop.runTurn(user,"owner")).toolRounds).toBe(1);
  expect(seen[0]!.tools.map(t=>t.name)).toEqual(["list_agents","recall_session"]);
  native = false;
  await loop.runTurn(user,"use dispatcher");
  expect(seen[1]!.tools.map(t=>t.name)).toContain("bash");
  expect(seen[1]!.resume).toBeUndefined();
  native = true;
  await loop.runTurn({kind:"user",id:"member"},"team");
  await loop.runTurn({kind:"agent",id:"peer"},"member delegated",{initiator:{kind:"user",id:"member"}});
  coordinated = true;
  await loop.runTurn(user,"delegate");
  coordinated = false;
  account = "team-test";
  await loop.runTurn(user,"pooled account");
  expect(seen.map(t=>!!t.nativeTools)).toEqual([true,false,false,false,false,false]);
  expect([approvals,executed]).toEqual([1,0]);
  ledger.close();
});

for (const provider of ["claude", "codex"] as const)
  test(provider + ": a coordinator's owner and Queue turns continue one native session, with the CLI's own tools only on the owner's", async () => {
    const ledger = new Ledger(), sessionId = ledger.createSession();
    const seen: Attempt[] = [], steers: boolean[] = [];
    const worker = { kind: "agent", id: "worker" } as const;
    const adapter: Adapter = { async run(t) {
      seen.push(t);
      // A steer joins only a turn whose tools it would get in its own turn.
      if (seen.length === 1) steers.push(loop.trySteerAgent(worker, "run git status for me", {}, user), loop.trySteer(user, "also check disk"));
      if (seen.length === 3) steers.push(loop.trySteer(user, "what is my RAM?"), loop.trySteerAgent(worker, "done", {}, user));
      return { outcome: "end", session: t.resume ?? "native-1" };
    } };
    const engine = new AutoEngine({ owner: user.id, cwd: "/tmp", route: { preferred: provider },
      pool: { accounts: async () => [{ provider, name: "personal", tags: [] }], limits: () => undefined, record() {} },
      adapters: { claude: speaking(adapter), codex: speaking(adapter) }, members: () => true, accepts: () => true });
    const loop = new AgentLoop({
      ledger, sessionId, broker: new CapabilityBroker(), owner: user, agent: { kind: "agent", id: "orchestrator" }, provider: engine,
      workspaces: new WorkspaceManager("none", async () => { throw Error("unexpected LM execution"); }),
      nativeTools: () => true,
      turnPolicy: (author) => author.kind === "user" && author.id === user.id ? { startedBy: "owner" }
        : { allowed: new Set(["list_agents"]), startedBy: "agent" },
      tools: ["bash", "read", "edit", "write", "list_agents"].map(name => ({
        spec: { name, description: name, inputSchema: {} }, grounded: false, capability: () => null, run: async () => "ran",
      })),
    });
    await loop.runTurn(user, "what is my CPU usage?");
    await loop.runTurn(worker, "run git status for me", { initiator: user });
    await loop.runTurn(user, "fix the typo yourself");
    // Each turn continues with the steer it accepted: the owner's in turn 1, the worker's in turn 2.
    expect(seen.map(t => t.resume)).toEqual([undefined, "native-1", "native-1", "native-1", "native-1"]);
    expect(seen.map(t => !!t.nativeTools)).toEqual([true, true, false, false, true]);
    expect(steers).toEqual([false, true, false, true]);
    // The worker's turn sees coordination tools only. LM's own workspace tools never reach a native session.
    expect(seen[2]!.tools.map(t => t.name)).toEqual(["list_agents", "recall_session"]);
    // Who started a turn stands in LM's own line at its start. The instructions stay the same.
    expect(seen.map(t => t.prompt.split("\n")[0]!).map(line => line.startsWith(TURN_LABEL) ? JSON.parse(line.slice(TURN_LABEL.length)).startedBy : null))
      .toEqual(["owner", null, "agent", null, "owner"]);
    expect(new Set(seen.map(t => t.instructions)).size).toBe(1);
    ledger.close();
  });

test("a refused turn takes the reset of the window that is full, never of one that isn't (task 1494)", async () => {
  const week = Date.now() + 5 * 86_400_000, soon = Date.now() + 4 * 60_000;
  let figures: Limits[] = [];
  const s = setup(async (t) => { for (const f of figures) t.quota(f); return { outcome: "limit" }; }, { preferred: "codex", only: "codex" });
  const refused = async () => { s.state.clear(); return s.loop.runTurn(user, "go").then(() => { throw Error("it ran"); }, (e: Error & { code?: string; detail?: { until?: number } }) => e); };
  // The provider's last figures are from before the turn: 41% of the week. When the full window resets isn't known.
  figures = [{ used: 41, resetsAt: week }];
  let e = await refused();
  expect(e).toMatchObject({ code: "no_account", message: "Your Codex plan is used up. Codex didn't say when it has room again. Send your message again later, or connect another account in Settings › Accounts." });
  expect(e.detail?.until).toBeUndefined();
  expect(s.state.get("codex")).toMatchObject({ used: 100, guess: true });
  expect(s.state.get("codex")!.resetsAt! - Date.now()).toBeLessThanOrEqual(300_000);
  // Figures that show the full window: its own time.
  figures = [{ used: 41, resetsAt: week }, { used: 100, resetsAt: soon }];
  e = await refused();
  expect(e.detail).toMatchObject({ whose: "u", connect: "another", until: soon });
  expect(s.state.get("codex")).toEqual({ used: 100, resetsAt: soon });
  // The next message starts nothing on the empty account, and says the same.
  const before = s.attempts.length;
  await expect(s.loop.runTurn(user, "again")).rejects.toThrow(e.message);
  expect(s.attempts.length).toBe(before);
  s.ledger.close();
});
test("a turn on the account LM chose uses that one only, or first, and later work stays where it was (task 1202)", async () => {
  const s = setup(async (t) => { t.text("hi"); return t.account.name === "codex" && refuse ? { outcome: "limit" } : ok; }, { preferred: "claude" });
  let refuse = false;
  const names = () => s.attempts.splice(0).map((a) => a.account.name);
  const run = (account?: { name: string; only?: boolean }) => new AgentLoop({ provider: s.engine, ledger: s.ledger, sessionId: s.id, tools: [], agent: { kind: "agent", id: "runner" },
    broker: new CapabilityBroker(), workspaces: new WorkspaceManager("none", async () => new LocalWorkspace("/tmp")), ...(account ? { turnPolicy: () => ({ account }) } : {}) }).runTurn(user, "go");
  await run();
  expect(names()).toEqual(["alpha"]);
  await run({ name: "codex", only: true });
  expect(names()).toEqual(["codex"]);
  // Like every agent's jobs, which start on the account of its last real work.
  s.ledger.append(s.id, { kind: "ext.agent.configured", author: user, payload: {} });
  await run();
  expect(names()).toEqual(["alpha"]);
  refuse = true;
  await expect(run({ name: "codex", only: true })).rejects.toThrow("Your Codex plan is used up. Codex didn't say when it has room again.");
  expect(names()).toEqual(["codex"]);
  s.state.clear();
  await run({ name: "codex" });
  expect(names()).toEqual(["codex", "alpha"]);
  // One that somebody shares is never the chosen one, whatever it is called.
  const lent = new AutoEngine({ owner: "u", route: { preferred: "claude" }, cwd: "/tmp", adapters: { claude: { run: async () => ok }, codex: { run: async () => ok } },
    pool: { accounts: async () => [{ name: "beta", provider: "claude", tags: [], lent: true }], limits: () => undefined, record() {} } });
  const loop = new AgentLoop({ provider: lent, ledger: s.ledger, sessionId: s.ledger.createSession(), tools: [], agent: { kind: "agent", id: "runner" }, broker: new CapabilityBroker(),
    workspaces: new WorkspaceManager("none", async () => new LocalWorkspace("/tmp")), turnPolicy: () => ({ account: { name: "beta", only: true } }) });
  await expect(loop.runTurn(user, "go")).rejects.toThrow();
});
test("work someone else started runs apart, and their words reach the owner's next turn only as history", async () => {
  const { engine, ledger, id, attempts } = setup(async (t) => ({ outcome: "end", session: t.apart ? "theirs" : "owners" }));
  let others = false;
  const loop = new AgentLoop({
    systemBlocks: ["MY-SKILLS"], othersBlocks: ["PROJECT-SKILLS"],
    provider: engine, ledger, sessionId: id, tools: [], agent: { kind: "agent", id: "runner" }, owner: user, nativeTools: () => true, othersWork: () => others,
    broker: new CapabilityBroker(), workspaces: new WorkspaceManager("none", async () => new LocalWorkspace("/tmp")),
  });
  await loop.runTurn(user, "mine");
  others = true; // the owner's word on a teammate's task
  await loop.runTurn(user, "look at @/secret");
  await loop.runTurn(user, "and again");
  others = false;
  await loop.runTurn(user, "now mine");
  expect(attempts.map((a) => [a.apart, !!a.nativeTools, a.resume])).toEqual([[undefined, true, undefined], [true, false, undefined], [true, false, "theirs"], [undefined, true, undefined]]);
  expect(attempts.map((a) => [a.instructions.includes("MY-SKILLS"), a.instructions.includes("PROJECT-SKILLS")])).toEqual([[true, false], [false, true], [false, true], [true, false]]);
  const last = attempts[3]!;
  expect(last.prompt.slice(0, last.prelude)).toContain("look at @/secret");
  expect(last.prompt.slice(last.prelude)).toBe('["user","u","now mine"]');
});
test("work for a teammate is apart whether or not the loop says so, and the owner's is not", async () => {
  const { pool, ledger, id } = setup(async () => ok), attempts: Attempt[] = [];
  const adapter: Adapter = { async run(t) { attempts.push(t); t.text("done"); return ok; } };
  const engine = new AutoEngine({ owner: "u", pool, route: { preferred: "claude" }, adapters: { claude: adapter, codex: adapter }, cwd: "/tmp", members: () => true, accepts: () => true });
  for (const author of [user, { kind: "user", id: "mate" } as const, { kind: "agent", id: "lead" } as const]) {
    ledger.append(id, { kind: "message.user", author, payload: "hi" });
    await engine.run({ sessionId: id, ledger, author, agent: { kind: "agent", id: "runner" }, signal: AbortSignal.timeout(5000), instructions: [], tools: [],
      ...(author.kind === "agent" ? { initiator: user } : {}), call: async () => "ok", steering: () => [] } as never);
  }
  expect(attempts.map((a) => [a.initiator?.id, a.apart])).toEqual([["u", undefined], ["mate", true], ["u", undefined]]);
  // Another agent's message is nobody's own words, on the owner's turn either.
  expect(attempts[2]!.prelude).toBe(attempts[2]!.prompt.length);
});
test("active session learns about peer and owner input before the next tool result", async () => {
  let notices = 0, consumed = 0;
  const { loop, attempts } = setup(async turn => {
    const off = turn.onSteering!(() => { notices++; });
    const peer = { kind: "agent", id: "lead" } as const;
    expect(loop.trySteerAgent(peer, "wrong owner")).toBeFalse();
    expect(loop.trySteerAgent(peer, "peer", { consumed: () => { consumed++; } }, user)).toBeTrue();
    expect(loop.trySteer(user, "owner")).toBeTrue();
    expect(notices).toBe(2);
    expect(consumed).toBe(0);
    const first = turn.previewSteering!()!;
    expect(first.text.slice(0, first.prelude)).toContain("peer");
    expect(first.text.slice(first.prelude)).toBe('["user","u","owner"]');
    first.accept();
    expect(consumed).toBe(1);
    off();
    loop.steer(user, "next");
    expect(notices).toBe(2);
    turn.previewSteering!()!.accept();
    return ok;
  }, { preferred: "codex" });
  await loop.runTurn(user, "start");
  expect(attempts).toHaveLength(1);
});

test("an agent works under the same project rules on either CLI, and an edit reaches its next turn", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "lm-rules-"));
  await mkdir(join(cwd, ".git"));
  await writeFile(join(cwd, "AGENTS.md"), "AGENTS RULE");
  await writeFile(join(cwd, "CLAUDE.md"), "CLAUDE RULE");
  const ledger = new Ledger(), seen: Attempt[] = [];
  const adapter: Adapter = { async run(t) { seen.push(t); return ok; } };
  const run = async (sessionId: string, only: "claude" | "codex", native: boolean, benchmark = false) => {
    const provider = new AutoEngine({ owner: user.id, cwd, benchmark, route: { preferred: only, only },
      pool: { accounts: async () => accounts, limits: () => undefined, record() {} }, adapters: { claude: speaking(adapter), codex: speaking(adapter) } });
    await new AgentLoop({ ledger, sessionId, provider, owner: user, agent: { kind: "agent", id: "worker" }, tools: [], nativeTools: () => native,
      projectRules: "for API providers only", broker: new CapabilityBroker(), workspaces: new WorkspaceManager("none", async () => new LocalWorkspace(cwd)),
    }).runTurn(user, "go");
    const { instructions, resume } = seen.at(-1)!;
    expect(instructions).not.toContain("for API providers only");
    // What LM adds to what the CLI reads by itself.
    return { gives: ["AGENTS RULE", "CLAUDE RULE", "NEW RULE"].filter(rule => instructions.includes(rule)), resumed: !!resume };
  };
  const claude = ledger.createSession(), codex = ledger.createSession();
  expect(await run(claude, "claude", true)).toEqual({ gives: ["AGENTS RULE"], resumed: false });
  expect(await run(codex, "codex", true)).toEqual({ gives: ["CLAUDE RULE"], resumed: false });
  // Without the CLI's own project settings, LM gives both.
  for (const only of ["claude", "codex"] as const)
    expect(await run(ledger.createSession(), only, false)).toEqual({ gives: ["AGENTS RULE", "CLAUDE RULE"], resumed: false });
  expect((await run(ledger.createSession(), "claude", true, true)).gives).toEqual(["AGENTS RULE", "CLAUDE RULE"]);
  // Unchanged rules continue the conversation. After an edit Codex starts a new thread with a handoff,
  // because a thread loads its rules only once.
  expect((await run(claude, "claude", true)).resumed).toBeTrue();
  expect((await run(codex, "codex", true)).resumed).toBeTrue();
  await writeFile(join(cwd, "CLAUDE.md"), "NEW RULE");
  expect(await run(claude, "claude", true)).toEqual({ gives: ["AGENTS RULE"], resumed: true });
  expect(await run(codex, "codex", true)).toEqual({ gives: ["NEW RULE"], resumed: false });
  // One file for both: nothing is given twice.
  await writeFile(join(cwd, "CLAUDE.md"), "@AGENTS.md");
  expect((await run(claude, "claude", true)).gives).toEqual([]);
  expect((await run(codex, "codex", true)).gives).toEqual([]);
  ledger.close();
});

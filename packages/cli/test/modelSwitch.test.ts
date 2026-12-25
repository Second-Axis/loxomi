import { expect, test } from "bun:test";
import {
  AgentLoop,
  parseEffort,
  AutoEngine,
  CapabilityBroker,
  Ledger,
  WorkspaceManager,
  type Adapter,
  type Attempt,
  type LedgerLike,
  type Pool,
  type Routing,
} from "@secondaxis/core";
import { HarnessServer } from "@secondaxis/server";
import { hintFor } from "../src/commands";
import * as attach from "../src/attach";
import { modelRows } from "../src/modelPicker";
import { modelChoice, modelRoute, switchable } from "../src/models";

const owner = { kind: "user", id: "owner" } as const;
function fixture(route: Routing = { preferred: "claude", tags: ["work"] }) {
  const attempts: Attempt[] = [];
  const ledger = new Ledger();
  const pool: Pool = {
    accounts: async () => [
      { provider: "codex", name: "excluded", tags: [] },
      { provider: "claude", name: "c", tags: ["work"] },
      { provider: "codex", name: "x", tags: ["work"] },
    ],
    limits: () => undefined,
    record() {},
  };
  const makeLoop = (sessionId: string, l: LedgerLike = ledger, broker = new CapabilityBroker()) => {
    const provider = switchable(owner.id, (choice) => {
      const adapter: Adapter = {
        async run(turn) {
          attempts.push(turn);
          turn.model?.(choice.id ?? "default", "selected");
          turn.text("finished task");
          return { outcome: "end", session: "thread-" + attempts.length };
        },
      };
      return new AutoEngine({
        owner: owner.id,
        pool,
        cwd: "/tmp",
        route: modelRoute(route, choice),
        scope: choice.arg,
        adapters: { codex: adapter, claude: adapter },
      });
    });
    return new AgentLoop({
      ledger: l,
      owner,
      broker,
      sessionId,
      provider,
      agent: { kind: "agent", id: "orchestrator" },
      tools: [],
      workspaces: new WorkspaceManager("none", async () => {
        throw Error();
      }),
    });
  };
  return { makeLoop, ledger, attempts };
}

test("model picker offers short names and supports exact model IDs", () => {
  for (const mode of ["chat", "attach"] as const) {
    expect(hintFor(mode, "/model astra-6.3").map((x) => x.value)).toEqual(["/model astra-6.3"]);
    expect(hintFor(mode, "/model").some((x) => x.value === "/model auto" && x.submit)).toBeTrue();
  }
  // Typing a family name offers each model under its real name; "opus" alone is the newest.
  expect(modelRows("auto", "OP").map((r) => r.value)).toEqual(["claude-opus-5-6", "claude-opus-5-5"]);
  expect(modelRows("claude-opus-5-5", "opus").map((r) => Bun.stripANSI(r.text).replace(/ +/g, " ")))
    .toEqual([" Claude Opus 5.6 claude-opus-5-6", "● Claude Opus 5.5 claude-opus-5-5"]);
  expect(modelChoice("gpt-6.3-astra").arg).toBe("astra-6.3");
  expect(modelChoice("opus").id).toBe("claude-opus-5-6");
  expect(() => modelChoice("unknown")).toThrow();
});

test("switches preserve history, restore auto, resume compatible threads and isolate other sessions", async () => {
  const { ledger, attempts, makeLoop } = fixture();
  const id = ledger.createSession(),
    other = ledger.createSession();
  const loop = makeLoop(id);
  expect(loop.sessionModel(owner)).toBe("auto");
  await loop.runTurn(owner, "keep the phrase river otter");
  loop.sessionModel(owner, "astra-6.3");
  expect(makeLoop(id).sessionModel(owner)).toBe("astra-6.3");
  expect(makeLoop(other).sessionModel(owner)).toBe("auto");
  expect(attempts).toHaveLength(1);
  await makeLoop(id).runTurn(owner, "what was it?");
  expect(attempts[1]!.account.name).toBe("x");
  expect(attempts[1]!.prompt).toContain("river otter");
  expect(attempts[1]!.resume).toBeUndefined();
  loop.sessionModel(owner, "astra-6.3");
  await loop.runTurn(owner, "continue");
  expect(attempts[2]!.resume).toEqual("thread-2");
  loop.sessionModel(owner, "sol-6.2");
  await loop.runTurn(owner, "change without crossing providers");
  expect(attempts[3]!.resume).toBeUndefined();
  expect(attempts[3]!.prompt).toContain("river otter");
  loop.sessionModel(owner, "auto");
  await loop.runTurn(owner, "continue with defaults");
  expect(attempts[4]!.account.name).toBe("c");
  expect(ledger.events(id).filter((e) => e.kind === "session.compacted")).toHaveLength(3);
  expect(ledger.events(id).filter((e) => e.kind === "ext.engine.preference")).toHaveLength(3);
  ledger.close();
});

test("one effort choice follows a model switch (ultracode on Claude, ultra on Codex) while attachments stay on the original turn", async () => {
  const { makeLoop, ledger, attempts } = fixture();
  const id = ledger.createSession();
  const image = { mediaType: "image/png", data: "iVBORw0KGgo=" } as const;
  try {
    // An older per-provider setting is replaced by the one choice and never revived on a switch.
    ledger.append(id, { kind: "ext.effort.preference", author: { kind: "system", id: "effort" },
      payload: { settings: { claude: "high", codex: "minimal" }, changedBy: owner.id } });
    makeLoop(id).sessionEffort(owner, parseEffort("ultra"));
    const loop = makeLoop(id);
    await loop.runTurn(owner, "describe [Image 1]", { images: [image] });
    loop.sessionModel(owner, "astra-6.3");
    await makeLoop(id).runTurn(owner, "continue");
    expect(attempts).toHaveLength(2);
    expect(attempts[0]).toMatchObject({ account: { provider: "claude" }, effort: "ultracode", images: [image] });
    expect(attempts[1]).toMatchObject({ account: { provider: "codex" }, effort: "ultra" });
    expect(attempts[1]!.images).toBeUndefined();
    expect(attempts[1]!.prompt).toContain("describe [Image 1]");
    expect(JSON.stringify(ledger.events(id))).not.toContain(image.data);
  } finally {
    ledger.close();
  }
});

test("a default read at each turn follows the team's re-picked model, and an owner's own choice still wins", () => {
  const ledger = new Ledger();
  const session = ledger.createSession();
  let team = "astra-6.3";
  const engine = switchable(owner.id, (choice) => ({ id: choice.arg, run: async () => { throw new Error("not run"); } }) as never, () => team);
  expect(engine.sessionModel!(ledger, session)).toBe("astra-6.3");
  team = "claude-opus-5-6";
  expect(engine.sessionModel!(ledger, session)).toBe("claude-opus-5-6");
  // A team file with "opus" written by hand means the newest Opus too.
  team = "opus";
  expect(engine.sessionModel!(ledger, session)).toBe("claude-opus-5-6");
  engine.sessionModel!(ledger, session, "claude-opus-5-5");
  team = "astra-6.3";
  expect(engine.sessionModel!(ledger, session)).toBe("claude-opus-5-5");
  expect(() => switchable(owner.id, () => ({ id: "x" }) as never, () => "no-such-model")).toThrow("Unknown model");
});

test("host restrictions and author checks apply before changing a preference", () => {
  const { makeLoop, ledger } = fixture({ only: "claude", preferred: "claude" });
  const id = ledger.createSession(),
    loop = makeLoop(id);
  expect(() => loop.sessionModel(owner, "astra-6.3")).toThrow("restricted");
  expect(() => loop.sessionModel({ kind: "agent", id: owner.id }, "opus")).toThrow("owner");
  expect(() => loop.sessionModel(owner, "made-up-model")).toThrow("Unknown model");
  expect(ledger.events(id)).toHaveLength(0);
  expect(modelRoute({ preferred: "claude", pin: "test", tags: ["a"] }, modelChoice("opus"))).toMatchObject({
    only: "claude",
    tags: ["a"],
    pin: "test",
  });
  ledger.close();
});

test("attach uses the owner's session route, no model request or default changes, even mid-turn", async () => {
  const { ledger, makeLoop, attempts } = fixture();
  const server = new HarnessServer({
    ledger,
    owner,
    makeLoop,
    broker: new CapabilityBroker(),
    ownerTurnsOnly: true,
    port: 0,
  });
  const { port } = server.start();
  try {
    const base = "http://127.0.0.1:" + port;
    const id = ledger.createSession();
    server.adopt(id);
    const s = { base, token: server.ownerToken, sessionId: id, me: owner, role: "owner" };
    expect(await attach.sessionModel(s, "main")).toBe("auto");
    expect(await attach.sessionModel(s, "main", "astra-6.3")).toBe("astra-6.3");
    expect(attempts).toHaveLength(0);
    await expect(attach.sessionModel(s, "main", "unknown")).rejects.toThrow("400");
    await expect(attach.sessionModel(s, "missing", "auto")).rejects.toThrow("404");
    const invite = await attach.invite(s, "viewer");
    const guest = await attach.redeemJoinLink(base + invite.joinPath, "guest");
    await expect(attach.sessionModel({ ...s, token: guest.token }, "main", "auto")).rejects.toThrow("403");
    expect(await attach.sessionModel(s, "main")).toBe("astra-6.3");
    const unsub = ledger.subscribe((e) => {
      if (e.kind === "ext.engine.started") server.loopFor(id)!.sessionModel(owner, "opus");
    });
    await server.submit(id, owner, "first").done;
    unsub();
    expect(attempts[0]!.account.provider).toBe("codex");
    await server.submit(id, owner, "next").done;
    expect(attempts[1]!.account.provider).toBe("claude");
    expect(attempts[1]!.prompt).toContain("first");
    expect(await attach.sessionModel(s, "main")).toBe("claude-opus-5-6");
  } finally {
    server.stop();
    ledger.close();
  }
});

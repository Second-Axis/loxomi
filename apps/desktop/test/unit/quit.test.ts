import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OwnerKeys } from "../../../factory-ui/lib/owner-keys";
import { mayQuit, notice, working, works, type Notice, type Place } from "../../src/quit";
import { Settings } from "../../src/settings";

const dir = mkdtempSync(join(tmpdir(), "lm-desktop-quit-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
// The page's own types are checked in apps/factory-ui, under other rules.
const { bridge } = await import("../../../factory-ui/lib/bridge" as string) as { bridge(...a: unknown[]): Promise<Response> };
const never = () => new AbortController().signal;

test("the message is right for agents here, on another computer and in a team", () => {
  const mac = { id: "a" }, box = { id: "b", on: "devbox" }, team = { id: "c", on: "Kabir's Mac", team: true as const };
  const of = (...p: Place[]) => notice(p).detail;
  expect(notice([mac])).toEqual({ message: "Your agents keep working after you quit LM",
    detail: "To stop them, click Cancel, then Stop Agents next to the project in the Projects window (⌘1)." });
  expect(of(box, { id: "d", on: "lab" }, { id: "e", on: "lab" })).toBe("They run on devbox and lab, not on this Mac. To stop one, click Cancel, open its chat and click Stop.");
  // A teammate can't stop the team's agents, so nothing says so.
  expect(of(team)).toBe("They run on Kabir's Mac, not on this Mac.");
  expect(of(team, mac, box).split("\n")).toEqual([
    "To stop the ones on this Mac, click Cancel, then Stop Agents next to the project in the Projects window (⌘1).",
    "The agents on devbox don't run on this Mac. To stop one, click Cancel, open its chat and click Stop.",
    "The agents on Kabir's Mac don't run on this Mac."]);
});

test("an agent works when the window says Working", () => {
  const agent = (state: string, more = {}) => ({ workers: [{ agentId: "x", running: true, activity: { state }, ...more }] });
  expect(["working", "idle", "waiting_approval", "waiting_answer", "offline"].map(s => works(agent(s)))).toEqual([true, false, false, false, false]);
  // An older LM has no activity, only whether a turn runs.
  expect([works({ workers: [{ agentId: "x", running: true }] }), works({ workers: [{ agentId: "x", running: true, waitingApproval: 1 }] }), works({})]).toEqual([true, false, false]);
  // A chat of its own counts. An agent's row under Sessions says nothing new.
  expect(works({ sessions: [{ sessionId: "s", running: true }] })).toBe(true);
  expect(works({ sessions: [{ sessionId: "s", running: true, waiting: "approval" }] })).toBe(false);
  expect(works({ ...agent("idle"), sessions: [{ sessionId: "x", running: true }] })).toBe(false);
});

test("LM's own server says where agents work, for a project here and one on another computer, and the key for it is gone afterwards", async () => {
  const keys = new OwnerKeys(join(dir, "keys")), state: Record<string, string> = { here: "working", quiet: "idle", box: "working", off: "none", slow: "working" };
  const list = () => Object.keys(state).map(id => ({ id, name: id, ...(id === "box" ? { machine: "devbox" } : {}) }));
  const host = (async (url: string | URL | Request) => {
    const u = new URL(String(url)), id = Object.keys(state)[Number(u.port) - 5000]!;
    if (id === "slow") await Bun.sleep(3000);
    const at = new Date().toISOString();
    return Response.json(u.pathname === "/sessions" ? { sessions: [] } : [{ name: "orchestrator", agentId: "x", running: false, activity: { state: state[id], since: at, at } }]);
  }) as unknown as typeof fetch;
  const lookup = async (p: { id: string }) => { if (state[p.id] === "none") throw new Error("not running"); return { base: "http://127.0.0.1:" + (5000 + Object.keys(state).indexOf(p.id)), token: "0123456789" }; };
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: r => bridge(r, () => { throw new Error("no stream"); }, lookup, list, host, undefined, keys) });
  const before = process.env.FACTORY_PORT;
  process.env.FACTORY_PORT = String(server.port);
  try {
    const places: Place[] = [{ id: "here" }, { id: "quiet" }, { id: "box", on: "devbox" }, { id: "off" }, { id: "slow" }, { id: "unknown" }], began = Date.now();
    expect(await working("http://127.0.0.1:" + server.port, places, keys, 700)).toEqual([{ id: "here" }, { id: "box", on: "devbox" }]);
    expect(Date.now() - began).toBeLessThan(2500);
    expect(readdirSync(keys.dir)).toEqual([]);
  } finally {
    if (before === undefined) delete process.env.FACTORY_PORT; else process.env.FACTORY_PORT = before;
    await server.stop(true);
  }
});

/** One quit. answer: the button, or undefined when nobody answers. */
function ask(o: { said?: boolean; busy?: boolean; answer?: number; signal?: AbortSignal; fails?: "working" | "show" | "save" }) {
  const shown: Notice[] = []; let saved = 0;
  const done = mayQuit({ said: !!o.said, saidNow: () => { if (o.fails === "save") throw new Error("disk full"); saved++; }, signal: o.signal ?? never(), ms: 60,
    working: async () => { if (o.fails === "working") throw new Error("no server"); return o.busy === false ? [] : [{ id: "a" }]; },
    show: async n => { shown.push(n); if (o.fails === "show") throw new Error("no window"); return o.answer ?? new Promise<number>(() => {}); } });
  return done.then(quits => ({ quits, shown: shown.length, saved }));
}

test("it comes once, only with a working agent, and Cancel keeps LM open", async () => {
  expect(await ask({ answer: 0 })).toEqual({ quits: true, shown: 1, saved: 1 });
  expect(await ask({ answer: 1 })).toEqual({ quits: false, shown: 1, saved: 1 });
  expect(await ask({ said: true, answer: 1 })).toEqual({ quits: true, shown: 0, saved: 0 });
  expect(await ask({ busy: false, answer: 1 })).toEqual({ quits: true, shown: 0, saved: 0 });
});

test("nothing holds a quit up: no answer, another quit meanwhile, or a fault", async () => {
  // Nobody may have read it, so it isn't marked as said.
  expect(await ask({})).toEqual({ quits: true, shown: 1, saved: 0 });
  const other = new AbortController(), waiting = ask({ signal: other.signal });
  other.abort();
  expect(await waiting).toMatchObject({ quits: true, saved: 0 });
  expect(await ask({ fails: "working" })).toEqual({ quits: true, shown: 0, saved: 0 });
  expect(await ask({ fails: "show" })).toEqual({ quits: true, shown: 1, saved: 0 });
  // The answer counts when it can't be written down.
  expect((await ask({ fails: "save", answer: 1 })).quits).toBe(false);
});

test("that it was said stays with the app's settings, through a restart and another choice of LM", () => {
  const file = join(dir, "settings.json"), build = { commit: "c", builtAt: "", version: "1" };
  writeFileSync(file, JSON.stringify({ version: 1, lmRoot: "/mine" }));
  const s = new Settings(file, build, {});
  expect(s.saidAgentsGoOn).toBe(false);
  s.agentsGoOnSaid();
  s.useBuiltin();
  expect(new Settings(file, build, {}).saidAgentsGoOn).toBe(true);
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ version: 1, builtin: true, saidAgentsGoOn: true });
});

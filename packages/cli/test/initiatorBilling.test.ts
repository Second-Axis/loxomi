// #489: agent work is billed to the human who started it. A member's job, and
// every agent turn delegated from it at any depth, runs only on that member's
// own subscription. When attribution, membership or capacity cannot be
// verified the turn fails with a stated reason and is never run on the owner,
// even though a healthy owner account is always present here. Fake accounts
// only; no provider is contacted.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AgentLoop, AutoEngine, CapabilityBroker, Ledger, WorkspaceManager,
  type Adapter, type LedgerEvent, type Pool, type Principal, type UserPrincipal,
} from "@secondaxis/core";
import { HarnessServer } from "@secondaxis/server";
import { TeamStore, type LoginClient } from "../src/teamCredentials";
import { Accounts } from "../src/accounts";
import { codexLaunch } from "../src/codex";

const FACTORY = "software-factory";
const owner: UserPrincipal = { kind: "user", id: "aakash" };
const kabir: UserPrincipal = { kind: "user", id: "kabir" };
const riya: UserPrincipal = { kind: "user", id: "riya" };
const lead: Principal = { kind: "agent", id: "backend-lead" };
const worker: Principal = { kind: "agent", id: "queue-runtime" };

class FakeLogin implements LoginClient {
  async start(home: string) {
    writeFileSync(join(home, "auth.json"), "{}", { mode: 0o600 });
    return { verificationUrl: "https://auth.openai.com/codex/device", userCode: "ABCD-EFGH", done: Promise.resolve(true) };
  }
  async probe() {
    return { type: "chatgpt", email: "kabir@example.test", plan: "plus", models: ["gpt-x"], defaultModel: "gpt-x" };
  }
}
function keys() {
  const map = new Map<string, string>();
  return {
    async get(o: { name: string }) { return map.get(o.name) ?? null; },
    async set(o: { name: string; value: string }) { map.set(o.name, o.value); },
    async delete(o: { name: string }) { return map.delete(o.name); },
  } as unknown as typeof Bun.secrets;
}
// The owner's account is healthy in every case below.
const OWNER_ACCOUNT = "owner-max";
const ownerPool: Pool = {
  async accounts() { return [{ provider: "codex", name: OWNER_ACCOUNT, tags: [] }]; },
  limits() { return undefined; },
  record() {},
};

const cleanup: (() => void)[] = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

async function rig() {
  const dir = mkdtempSync(join(tmpdir(), "lm-initiator-"));
  const team = new TeamStore(join(dir, "team"), FACTORY, owner, { keys: keys(), codex: new FakeLogin() });
  cleanup.push(() => team.close());
  team.setMember(owner, FACTORY, "kabir", "user");
  team.setMember(owner, FACTORY, "riya", "user");
  team.setCapacity(owner, FACTORY, "team");
  const started = await team.startLogin(kabir, FACTORY, { provider: "codex", label: "kabir-plus" });
  for (let i = 0; i < 100 && team.loginStatus(kabir, FACTORY, started.id).status !== "completed"; i++) await Bun.sleep(5);
  const [kabirSub] = team.subscriptionAccounts(kabir);
  expect(kabirSub).toBeDefined();

  const accounts = new Accounts(join(dir, "accounts"));
  // Every launch, and who it was billed to. Member subscriptions go through the
  // real launch path, which re-checks the holder against the initiator.
  const runs: { account: string; initiator?: string; home?: boolean }[] = [];
  let hold: Promise<void> | undefined;
  const adapter: Adapter = {
    async run(turn) {
      const launch = turn.account.name === OWNER_ACCOUNT ? undefined : await codexLaunch(turn.account, accounts, team.capacity().credentials, turn.initiator);
      runs.push({ account: turn.account.name, ...(turn.initiator ? { initiator: turn.initiator.id } : {}),
        ...(turn.account.name === OWNER_ACCOUNT ? {} : { home: !!launch }) });
      if (turn.account.name !== OWNER_ACCOUNT && !launch) return { outcome: "auth" };
      await hold;
      turn.text("done");
      return { outcome: "end", session: "s-" + runs.length };
    },
  };
  const capacity = team.capacity();
  const ledger = new Ledger(":memory:");
  const loops = new Map<string, AgentLoop>();
  const server = new HarnessServer({
    owner, ledger, broker: new CapabilityBroker(),
    makeLoop(sessionId, l, broker) {
      const engine = new AutoEngine({ owner: owner.id, cwd: dir, scope: sessionId, accepts: () => true, members: capacity.members,
        route: { preferred: "codex" }, adapters: { claude: adapter, codex: adapter }, pool: capacity.pool(ownerPool) });
      const loop = new AgentLoop({ ledger: l, sessionId, provider: engine, broker, owner, agent: { kind: "agent", id: "main" }, tools: [],
        workspaces: new WorkspaceManager("none", async () => { throw Error("unexpected workspace"); }) });
      loops.set(sessionId, loop);
      return loop;
    },
  });
  const session = () => { const id = ledger.createSession(); server.adopt(id); return id; };
  const lastStop = (id: string) => ledger.branch(id).filter((e: LedgerEvent) => e.kind === "turn.completed").at(-1)?.payload as
    { stopReason?: string; error?: string; code?: string } | undefined;
  const run = async (id: string, author: Principal, initiator?: UserPrincipal) => {
    await server.submit(id, author, "work", "main", [], { internal: author.kind === "agent", ...(initiator ? { initiator } : {}) }).done;
    return lastStop(id);
  };
  return { team, kabirSub: kabirSub!, runs, server, session, run, loops, ledger, holdOn: (p?: Promise<void>) => (hold = p) };
}

test("a member's delegated agent work, at every depth, runs only on that member's subscription", async () => {
  const r = await rig();
  const orchestrator = r.session(), workerSession = r.session(), nested = r.session();
  // member → orchestrator → worker → sub-worker: the host carries the same initiator at each hop.
  expect((await r.run(orchestrator, lead, kabir))?.stopReason).not.toBe("error");
  expect((await r.run(workerSession, worker, kabir))?.stopReason).not.toBe("error");
  expect((await r.run(nested, { kind: "agent", id: "sub-worker" }, kabir))?.stopReason).not.toBe("error");
  expect(r.runs).toEqual([1, 2, 3].map(() => ({ account: r.kabirSub.name, initiator: "kabir", home: true })));
  expect(r.runs.some((x) => x.account === OWNER_ACCOUNT)).toBe(false);
});

test("ordinary owner jobs keep running on the owner's accounts", async () => {
  const r = await rig();
  const s = r.session();
  await r.run(s, owner);
  await r.run(s, lead, owner);
  expect(r.runs).toEqual([{ account: OWNER_ACCOUNT, initiator: "aakash" }, { account: OWNER_ACCOUNT, initiator: "aakash" }]);
});

test("unverifiable attribution, revoked membership and unavailable capacity fail clearly and never run on the owner", async () => {
  const r = await rig();
  const s = r.session();
  // No initiator on agent work: refused, not charged to the owner by default.
  expect((await r.run(s, lead))?.error).toMatch(/no verified initiator/);
  // A member with no subscription of their own.
  expect((await r.run(s, lead, riya))?.error).toMatch(/^You have no account connected here/);
  // Someone who was never a member.
  expect((await r.run(s, lead, { kind: "user", id: "mallory" }))?.error).toMatch(/mallory is not an active member/);
  // Capacity switched away from "team" after the job was queued.
  r.team.setCapacity(owner, FACTORY, "personal");
  expect((await r.run(s, lead, kabir))?.error).toMatch(/Member capacity is off/);
  r.team.setCapacity(owner, FACTORY, "team");
  // Membership revoked after the job was queued: checked at selection, not at enqueue.
  r.team.removeMember(owner, FACTORY, "kabir");
  expect((await r.run(s, lead, kabir))?.error).toMatch(/kabir is not an active member/);
  expect(r.runs).toEqual([]);
  // Every refusal carries the structured code a scheduler blocks on.
  const refusals = r.ledger.branch(s).filter((e: LedgerEvent) => e.kind === "turn.completed").map((e) => (e.payload as { code?: string }).code);
  expect(refusals).toEqual(["initiator_refused", "no_account", "initiator_refused", "initiator_refused", "initiator_refused"]);
});

test("a member's subscription is re-checked at launch against the billed initiator", async () => {
  const r = await rig();
  const credentials = r.team.capacity().credentials;
  const accounts = new Accounts(mkdtempSync(join(tmpdir(), "lm-initiator-acc-")));
  expect(await codexLaunch(r.kabirSub, accounts, credentials, kabir)).toBeDefined();
  expect(await codexLaunch(r.kabirSub, accounts, credentials, riya)).toBeUndefined();
  expect(await codexLaunch(r.kabirSub, accounts, credentials, owner)).toBeUndefined();
});

test("queued inputs keep their own initiator, and a running turn refuses steering billed to someone else", async () => {
  const r = await rig();
  const s = r.session();
  let release!: () => void;
  r.holdOn(new Promise<void>((resolve) => (release = resolve)));
  const first = r.server.submit(s, lead, "member work", "main", [], { internal: true, initiator: kabir });
  for (let i = 0; i < 100 && !r.runs.length; i++) await Bun.sleep(5);
  const loop = r.loops.get(s)!;
  // Work for another person never joins the member's running turn, and the reverse.
  expect(loop.trySteerAgent(worker, "owner work", {}, owner)).toBe(false);
  expect(loop.trySteerAgent(worker, "unattributed", {})).toBe(false);
  expect(loop.trySteer(owner, "owner correction")).toBe(false);
  expect(loop.trySteerAgent(worker, "more member work", {}, kabir)).toBe(true);
  // Queued behind it: each runs in its own turn, billed to its own initiator.
  const second = r.server.submit(s, lead, "owner work", "main", [], { internal: true, initiator: owner });
  const third = r.server.submit(s, worker, "member again", "main", [], { internal: true, initiator: kabir });
  expect(second.queued && third.queued).toBe(true);
  r.holdOn(undefined);
  release();
  await Promise.all([first.done, second.done, third.done]);
  // The accepted same-member steer is a follow-up attempt inside the member's turn.
  expect(r.runs.map((x) => [x.account, x.initiator])).toEqual([
    [r.kabirSub.name, "kabir"], [r.kabirSub.name, "kabir"], [OWNER_ACCOUNT, "aakash"], [r.kabirSub.name, "kabir"],
  ]);
});

test("a person's own turn cannot be billed to someone else", async () => {
  const r = await rig();
  const s = r.session();
  expect((await r.run(s, kabir, owner))?.error).toMatch(/cannot be billed to someone else/);
  expect(r.runs).toEqual([]);
});

// #698 / #711: Bash from an authorized turn (the owner, a verified owner
// assignment, or verified Factory work) runs in the OS sandbox with no
// per-command prompt and no automatic review. Explicit rules, publishing,
// force pushes and unverified requesters keep their protections.
// Settings are parsed from in-memory files, and the bash tool only records
// that it ran, so this needs no ~/.claude, ~/.codex or nested sandbox.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AgentLoop, CapabilityBroker, FakeProvider, hasLocalSandbox, Ledger, type Principal, type ToolDef } from "@secondaxis/core";
import { loadDeveloperPolicy } from "../src/policyImport";
import { publishes } from "../src/readOnlyShell";

const owner = { kind: "user", id: "owner" } as const;
const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });

// The reported diagnostic shape (#697), with loopback headers and a formatter.
const PROBE = "curl -s -m 5 -X POST http://127.0.0.1:3410/api/factory -H 'x-factory: 1' -H 'content-type: application/json' " +
  "-d '{\"op\":\"team\"}' | python3 -c 'import json,sys; print(sorted(json.load(sys.stdin)))'";
const ROUTINE = [
  "curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3410/ && " + PROBE,
  "bun test packages/core && bun run build",
  "cd packages/cli && npm run lint 2>&1 | tail -20; echo done",
  "git status --short && git add -- README.md && git commit -m 'save work'",
  "python3 - <<'PY'\nprint(6 * 7)\nPY",
];

function setup(claude: object = { ask: ["Bash(needs-human:*)"], deny: ["Bash(blocked:*)"] }) {
  const home = mkdtempSync(join(tmpdir(), "bash-default-"));
  roots.push(home);
  const root = join(home, "project");
  mkdirSync(root);
  // Automatic review is configured, as on the owner's host.
  const files: Record<string, string> = {
    [join(home, ".codex", "config.toml")]: 'sandbox_mode="workspace-write"\napproval_policy="on-request"\napprovals_reviewer="auto_review"',
    [join(home, ".claude", "settings.json")]: JSON.stringify({ permissions: claude }),
  };
  const read = (path: string) => {
    const text = files[path];
    if (text === undefined) throw Object.assign(new Error("missing"), { code: "ENOENT" });
    return text;
  };
  return { access: loadDeveloperPolicy(root, owner.id, home, false, read), root };
}

/** One turn through the real loop. Returns whether bash ran, approvals asked and reviews made. */
async function turn(opts: {
  command: string; author?: Principal; factoryPeer?: (who: Principal) => boolean; assignment?: (who: Principal) => string | undefined;
}) {
  const { access, root } = setup();
  const ledger = new Ledger(":memory:");
  const broker = new CapabilityBroker();
  const sid = ledger.createSession();
  const reviewer = new FakeProvider([FakeProvider.text("ASK")]);
  let ran = 0;
  const bash: ToolDef = {
    spec: { name: "bash", description: "shell", inputSchema: { type: "object", properties: { command: { type: "string" } } } },
    grounded: true, capability: () => null, run: async () => { ran++; return "ok"; },
  };
  const session = access.localSession(root, () => reviewer, false, opts.assignment, true, undefined, true, false, opts.factoryPeer);
  const approvals: string[] = [];
  const loop = new AgentLoop({
    ledger, sessionId: sid, broker, agent: { kind: "agent", id: "worker" }, tools: [bash], ...session,
    provider: new FakeProvider([FakeProvider.toolCall("c1", "bash", { command: opts.command }), FakeProvider.text("done")]),
    onApprovalNeeded: async (id) => {
      const a = broker.getApproval(id)!;
      approvals.push(a.capability);
      broker.resolve(id, a.owner, "denied");
      return { resolution: "denied", resolvedBy: a.owner };
    },
  });
  await loop.runTurn(opts.author ?? owner, "Check the local Factory health and run the tests");
  const events = ledger.branch(sid);
  ledger.close();
  return {
    ran, approvals, reviews: reviewer.requests.length,
    approvalEvents: events.filter((e) => e.kind === "approval.requested").length,
    decision: session.localAccess.classify(opts.author ?? owner, "bash", { command: opts.command }),
  };
}

const sender = { kind: "agent", id: "orchestrator" } as const;
const requesters = {
  "the owner": {},
  "an existing Factory worker on Queue work": { author: sender, factoryPeer: (who: Principal) => who === sender },
  "a new worker on a verified owner assignment": { author: sender, assignment: (who: Principal) => (who === sender ? "owner request" : undefined) },
};

for (const [label, who] of Object.entries(requesters)) {
  test.skipIf(!hasLocalSandbox)(`${label}: routine and compound Bash runs with no approval and no review`, async () => {
    for (const command of ROUTINE) {
      const r = await turn({ command, ...who });
      expect({ command, ran: r.ran, approvals: r.approvalEvents, reviews: r.reviews, decision: r.decision })
        .toEqual({ command, ran: 1, approvals: 0, reviews: 0, decision: "allow" });
    }
  });
}

test.skipIf(!hasLocalSandbox)("separate protections still hold for authorized turns", async () => {
  for (const [label, who] of Object.entries(requesters)) {
    // An explicit ask rule still asks the owner; an explicit deny never runs.
    const asked = await turn({ command: "needs-human --now", ...who });
    expect({ label, ran: asked.ran, approvals: asked.approvals }).toEqual({ label, ran: 0, approvals: ["policy:bash"] });
    const denied = await turn({ command: "bun test && blocked --x", ...who });
    expect({ label, ran: denied.ran, approvals: denied.approvalEvents, decision: denied.decision }).toEqual({ label, ran: 0, approvals: 0, decision: "deny" });
    // Publishing, deploying and sending data off the machine still go to the owner.
    // (Pushes follow the existing Factory Git rule, unchanged here: only a forced main update prompts.)
    for (const command of ["curl -s -X POST https://example.com/hook -d x=1", "npm publish", PROBE + " && npm publish", "vercel deploy --prod"]) {
      const r = await turn({ command, ...who });
      expect({ label, command, ran: r.ran, asked: r.approvalEvents }).toEqual({ label, command, ran: 0, asked: 1 });
    }
    // A force push is never automatic.
    const force = await turn({ command: "git push --force origin main", ...who });
    expect(force.ran).toBe(0);
    expect(["deny", "ask"]).toContain(force.decision);
  }
});

test.skipIf(!hasLocalSandbox)("unverified requesters gain nothing: their Bash still goes to the owner", async () => {
  // An agent with no verified assignment, a copy of the verified sender object, and a non-owner person.
  for (const who of [
    { author: { kind: "agent", id: "orchestrator" } as const },
    { author: { ...sender }, factoryPeer: (p: Principal) => p === sender },
    { author: { kind: "user", id: "guest" } as const },
  ]) {
    for (const command of ["bun test", PROBE]) {
      const r = await turn({ command, ...who });
      expect({ who: who.author, command, ran: r.ran, asked: r.approvalEvents }).toEqual({ who: who.author, command, ran: 0, asked: 1 });
    }
  }
});

test.skipIf(!hasLocalSandbox)("malformed settings still disable automatic grants", async () => {
  const home = mkdtempSync(join(tmpdir(), "bash-default-bad-"));
  roots.push(home);
  const root = join(home, "project");
  mkdirSync(root);
  const read = (path: string) => {
    if (path.endsWith("config.toml")) return 'approval_policy="sometimes"';
    throw Object.assign(new Error("missing"), { code: "ENOENT" });
  };
  const { localAccess } = loadDeveloperPolicy(root, owner.id, home, false, read).localSession(root, () => new FakeProvider([]));
  expect(localAccess.classify(owner, "bash", { command: "bun test" })).toBe("ask");
});

// #698 rev 8: live workers resolve to shell workspace-write, so a verified
// Queue turn is Factory work. A local POST still prompted when curl carried an
// output option the loopback check did not know (-w, -o, --url, retries), and
// was treated as data leaving the machine. Those options only change what curl
// prints or writes inside the sandbox.
const LOOPBACK_OK = [
  "curl -sS -X POST http://127.0.0.1:3410/api/factory -H 'x-factory: 1' -H 'content-type: application/json' --data '{\"op\":\"team\"}' -w '\\n%{http_code}' -o out.json",
  "curl -fsS --max-time 5 -XPOST -d '{\"op\":\"factories\"}' -H 'x-factory: 1' --url http://localhost:3410/api/factory --retry 2 | python3 -c 'import sys; print(len(sys.stdin.read()))'",
  "curl -s -w '%{http_code}' -o /dev/null -X POST http://[::1]:3410/api/factory -d '{}' && echo ok",
];
const LOOPBACK_GUARDED = [
  "curl -sSL -X POST http://127.0.0.1:3410/api/factory -d x",
  "curl -x http://proxy.example:8080 -X POST http://127.0.0.1:3410/ -d x",
  "curl --resolve localhost:3410:203.0.113.5 -X POST http://localhost:3410/ -d x",
  "curl --connect-to localhost:3410:example.com:443 -X POST http://localhost:3410/ -d x",
  "curl -K cfg -X POST http://127.0.0.1:3410/ -d x",
  "curl -w '%{http_code}' -o /dev/null -X POST https://example.com/hook -d x=1",
  "curl -X POST http://127.0.0.1:3410/ --url https://example.com/ -d x",
  "curl -X POST http://127.0.0.1.example.com/ -d x",
  "curl -X POST $FACTORY_URL -d x",
];

test("loopback curl with output, timing and retry options is local; redirects, proxies, host remaps and other hosts are not", () => {
  for (const command of LOOPBACK_OK)
    for (const segment of command.split(/ \| | && /))
      expect({ segment, publishes: publishes(segment, false, true) }).toEqual({ segment, publishes: false });
  for (const command of LOOPBACK_GUARDED) expect({ command, publishes: publishes(command, false, true) }).toEqual({ command, publishes: true });
  // Only authorized Factory work gets the loopback exemption at all.
  expect(publishes(LOOPBACK_OK[0]!, false, false)).toBe(true);
});

for (const [label, who] of Object.entries(requesters)) {
  test.skipIf(!hasLocalSandbox)(`${label}: local Factory API checks with curl output options run with no approval`, async () => {
    for (const command of LOOPBACK_OK) {
      const r = await turn({ command, ...who });
      expect({ command, ran: r.ran, approvals: r.approvalEvents, reviews: r.reviews, decision: r.decision })
        .toEqual({ command, ran: 1, approvals: 0, reviews: 0, decision: "allow" });
    }
    for (const command of LOOPBACK_GUARDED) {
      const r = await turn({ command, ...who });
      expect({ command, ran: r.ran, asked: r.approvalEvents }).toEqual({ command, ran: 0, asked: 1 });
    }
  });
}

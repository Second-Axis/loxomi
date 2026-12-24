// #686: the owner's cross-worker approvals view. Live requests from this
// Factory's agents only, redacted, and a decision reaches exactly the one
// request it names, once. Fake requests through the real scheduler, broker and
// HTTP routes; no live approval and no provider.
import { expect, test } from "bun:test";
import { AgentLoop, CapabilityBroker, FakeProvider, Ledger, WorkspaceManager, type Principal } from "@secondaxis/core";
import { approvalDetails, HarnessServer } from "../src/server";

const owner = { kind: "user", id: "aakash" } as const;
const FACTORY = "software-factory";
const SECRET = "sk-" + "ant-" + "api03-" + "Z".repeat(40); // fake, split for secret scanners

function fixture() {
  const ledger = new Ledger(":memory:");
  const broker = new CapabilityBroker();
  const agentFor = new Map<string, string>();
  const ran = new Map<string, number>();
  const server: HarnessServer = new HarnessServer({
    owner, ledger, broker, factoryId: FACTORY,
    makeLoop: (sessionId, l, b, awaitApproval) => new AgentLoop({
      sessionId, ledger: l, broker: b, owner, agent: { kind: "agent", id: agentFor.get(sessionId)! },
      provider: new FakeProvider([
        FakeProvider.toolCall("c1", "bash", { command: "deploy --token=" + SECRET + " && echo ok" }),
        FakeProvider.text("done"),
      ]),
      workspaces: new WorkspaceManager("none", async () => { throw Error("unexpected workspace"); }),
      onApprovalNeeded: awaitApproval, policy: { bash: { "*": "ask" } },
      tools: [{
        spec: { name: "bash", description: "gated", inputSchema: { type: "object" } },
        grounded: false, capability: () => null,
        run: async () => { ran.set(sessionId, (ran.get(sessionId) ?? 0) + 1); return "ran"; },
      }],
    }),
  });
  const session = (agent: string) => {
    const id = ledger.createSession();
    agentFor.set(id, agent);
    server.adopt(id);
    return id;
  };
  const call = async (method: string, path: string, body?: object, token = server.ownerToken) => {
    const res = await server["route"](new Request("http://localhost" + path, {
      method, ...(body ? { body: JSON.stringify(body) } : {}),
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    }), { upgrade: () => false });
    return { status: res!.status, json: await res!.json() as any };
  };
  return { ledger, broker, server, session, call, ran };
}

async function waitFor(check: () => boolean) {
  for (let i = 0; i < 200 && !check(); i++) await Bun.sleep(5);
  expect(check()).toBe(true);
}

test("the Factory view lists only live worker requests, redacted, and only for the owner", async () => {
  const f = fixture();
  const queue = f.session("queue-runtime"), docs = f.session("docs"), chat = f.session("main");
  const turns = [queue, docs, chat].map((s) => f.server.submit(s, owner, "go"));
  await waitFor(() => f.server.liveApprovals(owner).length === 3);
  // A request left by a previous process has no waiting turn.
  f.broker.requestConfirmation("bash", owner, { kind: "agent", id: "docs" }, docs, { tool: "bash", input: { command: "old" } });

  const list = await f.call("GET", "/approvals/pending?scope=factory");
  expect(list.status).toBe(200);
  expect(list.json.factory).toBe(FACTORY);
  const rows = list.json.approvals as any[];
  // The owner's plain chat and the stale record are not in this view.
  expect(rows.map((r) => r.worker).sort()).toEqual(["docs", "queue-runtime"]);
  for (const r of rows) {
    expect(r).toMatchObject({ tool: "bash", confirmation: true, details: "deploy --token=[redacted] && echo ok" });
    expect(typeof r.requestedAt).toBe("number");
    expect(r.input).toBeUndefined();
  }
  expect(JSON.stringify(list.json)).not.toContain(SECRET);
  expect((await f.call("GET", "/approvals/pending?factory=" + FACTORY)).json.approvals).toHaveLength(2);
  expect(await f.call("GET", "/approvals/pending?factory=another-factory")).toMatchObject({ status: 404, json: { code: "factory_not_found" } });
  // The unscoped list is unchanged for existing clients.
  expect((await f.call("GET", "/approvals/pending")).json.approvals).toHaveLength(4);

  // A member of a session gets nothing from the Factory view.
  const invite = await f.call("POST", "/session/" + docs + "/invite", { role: "driver" });
  const joined = await f.call("POST", invite.json.joinPath, { name: "kabir" }, "");
  expect(await f.call("GET", "/approvals/pending?scope=factory", undefined, joined.json.token)).toMatchObject({ status: 403, json: { code: "forbidden" } });

  for (const a of f.server.liveApprovals(owner)) f.server.resolveApproval(a.id, owner, "denied");
  await Promise.all(turns.map((t) => t.done));
  f.ledger.close();
});

test("a decision reaches exactly the named request once; mismatched, stale, forged, duplicate and member decisions are refused", async () => {
  const f = fixture();
  const queue = f.session("queue-runtime"), docs = f.session("docs");
  const turns = [queue, docs].map((s) => f.server.submit(s, owner, "go"));
  await waitFor(() => f.server.liveApprovals(owner).length === 2);
  const rows = (await f.call("GET", "/approvals/pending?scope=factory")).json.approvals as any[];
  const a = rows.find((r) => r.worker === "queue-runtime")!, b = rows.find((r) => r.worker === "docs")!;
  const decide = (id: string, extra: object = {}, token?: string) =>
    f.call("POST", "/approvals/" + id + "/resolve", { resolution: "approved", factory: FACTORY, requireLive: true, ...extra }, token);

  // The id belongs to another worker's session: refused, nothing decided.
  expect(await decide(a.id, { sessionId: b.sessionId })).toMatchObject({ status: 409, json: { code: "mismatch" } });
  expect(await decide(a.id, { sessionId: a.sessionId, factory: "another-factory" })).toMatchObject({ status: 404, json: { code: "factory_not_found" } });
  // A list decision is for this one call, never a standing grant.
  expect(await decide(a.id, { sessionId: a.sessionId, scope: "standing" })).toMatchObject({ status: 400, json: { code: "invalid" } });
  expect(await f.call("POST", "/approvals/" + a.id + "/resolve", { resolution: "maybe" })).toMatchObject({ status: 400, json: { code: "invalid" } });
  // Forged id.
  expect(await decide("apr_forged", { sessionId: a.sessionId })).toMatchObject({ status: 404, json: { code: "unknown" } });
  // A session member cannot decide the owner's request.
  const invite = await f.call("POST", "/session/" + docs + "/invite", { role: "driver" });
  const joined = await f.call("POST", invite.json.joinPath, { name: "kabir" }, "");
  expect(await decide(b.id, { sessionId: b.sessionId }, joined.json.token)).toMatchObject({ status: 403, json: { code: "forbidden" } });
  expect(f.server.liveApprovals(owner)).toHaveLength(2);
  expect(f.ran.size).toBe(0);

  // The real decision: only queue-runtime's call runs, once.
  expect(await decide(a.id, { sessionId: a.sessionId })).toMatchObject({ status: 200, json: { resolved: "approved" } });
  await turns[0]!.done;
  expect(f.ran.get(queue)).toBe(1);
  expect(f.ran.get(docs)).toBeUndefined();
  expect(f.server.liveApprovals(owner).map((x) => x.id)).toEqual([b.id]);
  // Duplicate: already decided, never a second delivery.
  expect(await decide(a.id, { sessionId: a.sessionId })).toMatchObject({ status: 409, json: { code: "already_resolved", resolution: "approved" } });
  expect(f.ran.get(queue)).toBe(1);

  // Stale: a record with no waiting turn is not decided from the list.
  const stale = f.broker.requestConfirmation("bash", owner, { kind: "agent", id: "docs" }, docs, { tool: "bash", input: { command: "old" } });
  expect(await decide(stale.id, { sessionId: docs })).toMatchObject({ status: 409, json: { code: "stale" } });
  expect(f.broker.getApproval(stale.id)?.resolution).toBeUndefined();

  expect(await f.call("POST", "/approvals/" + b.id + "/resolve", { resolution: "denied", sessionId: b.sessionId, requireLive: true }))
    .toMatchObject({ status: 200, json: { resolved: "denied" } });
  await turns[1]!.done;
  expect(f.ran.get(docs)).toBeUndefined();
  f.ledger.close();
});

test("details show the command, path or field names, with secrets masked and length bounded", () => {
  expect(approvalDetails({ command: "curl -H 'Authorization: Bearer abc.def' https://x" })).toBe("curl -H 'Authorization: [redacted]' https://x");
  expect(approvalDetails({ path: "/srv/app/.env" })).toBe("/srv/app/.env");
  expect(approvalDetails({ to: "a@b.c", body: "password=hunter2" })).toBe("fields: to, body");
  expect(approvalDetails({ command: "export GITHUB=ghp_" + "a".repeat(36) })).toBe("export GITHUB=[redacted]");
  expect(approvalDetails({ command: "x".repeat(500) })).toHaveLength(200);
  expect(approvalDetails(undefined)).toBe("");
  expect(approvalDetails({ command: "rm \u202etxt.b\u202c a\u200b" })).toBe("rm [U+202E]txt.b[U+202C] a[U+200B]");
  // #158: a native action's host summary instead of 'fields: preview'; host-masked values stay as they are.
  expect(approvalDetails({ preview: "WebFetch {\n  \"url\": \"https://x\"\n}" }, "WebFetch {\n  \"url\": \"https://x\"\n}")).toBe("WebFetch { \"url\": \"https://x\" }");
  expect(approvalDetails({ command: "deploy --token=[hidden]", preview: "cwd: /w\n$ deploy --token=[hidden]" }, "x")).toBe("deploy --token=[hidden]");
});

test("the Factory view gives a native CLI action's full preview, and only for the host's native label", async () => {
  const f = fixture();
  const worker = f.session("hosting");
  const native = { command: "node release.mjs --token=" + SECRET, cwd: "/srv/relay", preview: "cwd: /srv/relay\n$ node release.mjs --token=" + SECRET };
  const turn = f.server.submit(worker, owner, "go");
  await waitFor(() => f.server.liveApprovals(owner).length === 1);
  // Records shaped like the loop's native relay, waiting on the same live turn's waiter.
  const live = f.server.liveApprovals(owner)[0]!;
  const asked = f.broker.requestConfirmation("native:claude.Bash", owner, { kind: "agent", id: "hosting" }, worker,
    { tool: "claude.Bash", input: native, intent: "Release the relay" });
  const forged = f.broker.requestConfirmation("policy:deploy", owner, { kind: "agent", id: "hosting" }, worker,
    { tool: "deploy", input: { preview: "looks harmless" } });
  for (const a of [asked, forged]) void f.server.awaitApproval(a.id, undefined, "main");
  const rows = (await f.call("GET", "/approvals/pending?scope=factory")).json.approvals as any[];
  expect(rows.find((r) => r.id === asked.id)).toMatchObject({
    tool: "claude.Bash", capability: "native:claude.Bash", intent: "Release the relay",
    details: "node release.mjs --token=[redacted]", preview: "cwd: /srv/relay\n$ node release.mjs --token=[redacted]",
  });
  // An ordinary request's own 'preview' argument is never shown as the host's preview.
  expect(rows.find((r) => r.id === forged.id).preview).toBeUndefined();
  expect(rows.find((r) => r.id === live.id).preview).toBeUndefined();
  expect(JSON.stringify(rows)).not.toContain(SECRET);
  for (const a of f.server.liveApprovals(owner)) f.server.resolveApproval(a.id, owner, "denied");
  await turn.done;
  f.ledger.close();
});

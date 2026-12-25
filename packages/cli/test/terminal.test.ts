import { expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { ApprovalQueue, pickApproval, approvalFrame, approvalKey, newChoice } from "../src/approval";
import { composer, adjacent, pasteText, readLineRaw } from "../src/lineEditor";
import { busyAfter, TurnActivity } from "../src/status";
import { safeText, width } from "../src/ui";
import * as attach from "../src/attach";
import { footer, meter, roster, accountList, help } from "../src/dashboard";
import { hintFor } from "../src/commands";

/** Only a real hang reaches it: a busy Mac runs these tests many times slower (task 1239). */
setDefaultTimeout(60_000);

const actor = { id: "owner", kind: "user" };
const call = (command: string, callId = "a") => ({
  kind: "tool.call" as const,
  sessionId: "s",
  payload: { tool: "bash", callId, input: { command } },
});
const request = {
  sessionId: "s",
  kind: "approval.requested" as const,
  payload: { approvalId: "confirm", tool: "bash", owner: actor, intent: "Check the local invite policy" },
};
const resolved = { sessionId: "s", kind: "approval.resolved" as const, payload: { approvalId: "confirm" } };
test("replay presents only outstanding requests, scoped by owner and stream, including older hosts", () => {
  const q = new ApprovalQueue("owner");
  q.observe(call("grep invite"));
  q.observe({ ...call("other workspace"), sessionId: "other" });
  q.observe({ ...call("other stream"), streamId: "branch" });
  q.observe(request);
  expect(q.current("s")?.detail).toBe("grep invite");
  expect(q.current("other")).toBeUndefined();
  expect(q.current("s", "branch")).toBeUndefined();
  const other = new ApprovalQueue("viewer");
  other.observe(request);
  expect(other.current("s")).toBeUndefined();
  q.observe(resolved);
  expect(q.current("s")).toBeUndefined();
  q.observe(request);
  q.observe({ sessionId: "s", kind: "turn.completed", payload: {} });
  expect(q.current("s")).toBeUndefined();
  expect(busyAfter(request.kind, true)).toBe(false);
  expect(busyAfter(resolved.kind, false)).toBe(true);
});
test("concurrent tool calls are correlated by ID, never guessed", () => {
  const q = new ApprovalQueue("owner");
  q.observe(call("first"));
  q.observe(call("second", "b"));
  q.observe(request);
  expect(q.current("s")?.detail).toMatch(/unavailable/);
  q.observe(resolved);
  q.observe({ ...request, payload: { ...request.payload, callId: "a" } });
  expect(q.current("s")?.detail).toBe("first");
});
test("a lone Esc interrupts once and keeps the draft, while navigation, paste and model selection do not", async () => {
  let stops = 0;
  const editor = { prompt: "", onEscape: () => { stops++; } };
  const muted = spyOn(process.stdout, "write").mockImplementation(() => true);
  try {
    const line = readLineRaw(editor);
    const key = (chunk: string) => process.stdin.emit("data", chunk);
    key("draft");
    key("\x1b");
    key("[D");
    key("\x1b[C");
    key("\x1bOA");
    key("\x1b[200~!\x1b[201~");
    key("\x1b");
    await Bun.sleep(65);
    key("\r");
    expect(await line).toBe("draft!");
    expect(stops).toBe(1);
    const picker = readLineRaw({ ...editor, cancelOnEscape: true });
    key("\x1b");
    expect(await picker).toBe("");
    expect(stops).toBe(1);
  } finally {
    muted.mockRestore();
  }
});

test("a decision requires a separate selection and confirmation, and cannot be sent twice", () => {
  const c = newChoice("a");
  for (const key of ["\r", "1\r", "y", "approve", " "]) expect(approvalKey(c, key)).toBeUndefined();
  expect(c.selected).toBeNull();
  approvalKey(c, "1");
  expect(approvalKey(c, "\t")).toBe("edit");
  expect(c.selected).toBeNull();
  c.editing = false;
  approvalKey(c, "\x1b[B");
  expect(approvalKey(c, "\r")).toBe("approved");
  expect(approvalKey(c, "\r")).toBeUndefined();
  const d = newChoice("b");
  approvalKey(d, "2");
  expect(approvalKey(d, "\r")).toBe("denied");
});
test("slash approval rejects ambiguous and cross-session targets", () => {
  const list = [
    { sessionId: "other", id: "ab0" },
    { sessionId: "s", id: "ab1" },
    { sessionId: "s", id: "ab2" },
  ];
  expect(pickApproval(list, "s", "ab0")).toBeUndefined();
  expect(() => pickApproval(list, "s")).toThrow("Multiple");
  expect(() => pickApproval(list, "s", "ab")).toThrow("Multiple");
  expect(pickApproval(list, "s", "ab2")?.id).toBe("ab2");
});
test("the attach client limits approvals to the attached session and only grants once", async () => {
  let scope = "";
  const host = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      if (req.method === "GET")
        return Response.json({
          approvals: [
            { id: "a", sessionId: "s" },
            { id: "b", sessionId: "other" },
          ],
        });
      scope = ((await req.json()) as { scope: string }).scope;
      return Response.json({ ok: true });
    },
  });
  try {
    const session = {
      base: "http://127.0.0.1:" + host.port,
      sessionId: "s",
      token: "test",
      role: "owner",
      me: { kind: "user" as const, id: "owner" },
    };
    expect((await attach.pendingApprovals(session)).map((a) => a.id)).toEqual(["a"]);
    await attach.resolveApproval(session, "a", "approved");
    expect(scope).toBe("once");
  } finally {
    host.stop(true);
  }
});
test("control codes and common secrets cannot change the approval prompt", () => {
  const line = safeText("echo \x1b[2J\u202e TOKEN=topsecret Bearer aaa");
  expect(line).not.toMatch(/[\x1b\u202e]|topsecret|aaa/);
  expect(line).toContain("[hidden]");
});
test("command paging reaches the final argument, even in a short terminal", () => {
  const q = new ApprovalQueue("owner");
  q.observe(call("ls " + "directory/".repeat(140) + "final"));
  q.observe(request);
  for (const [cols, rows] of [
    [24, 8],
    [40, 13],
    [95, 36],
    [140, 22],
  ] as const) {
    const choice = newChoice("confirm");
    choice.page = 999;
    const f = approvalFrame(q.current("s")!, choice, cols, rows);
    expect(f.regionBottom).toBeGreaterThanOrEqual(2);
    expect(f.regionBottom + f.rows.size).toBe(rows);
    expect([...f.rows.values()].some((r) => r.includes("final") || r.includes("al"))).toBeTrue();
    for (const row of f.rows.values()) expect(width(row)).toBeLessThan(cols);
  }
});
test("composer uses terminal cells, preserves the final cursor cell and bounds the scroll region across resizes", () => {
  const text = "👩‍💻漢e\u0301";
  expect(adjacent(text, text.length, -1)).toBe(text.indexOf("e"));
  expect(adjacent(text, 0, 1)).toBe(text.indexOf("漢"));
  expect(pasteText("one\r\ntwo\r/approve\x1b")).toEqual("one\ntwo\n/approve");
  for (const cols of [24, 44, 80, 140]) {
    for (const height of [8, 11, 32]) {
      for (const buffer of ["", "z".repeat(cols - 7), text.repeat(80), "x\n".repeat(15)]) {
        const f = composer({
          cols,
          height,
          buffer,
          cursor: buffer.length,
          prompt: "❯ ",
          hintLines: [],
          placeholder: "Ask…",
          footer: "context",
          status: "Working",
        });
        expect(f.regionBottom).toBeGreaterThanOrEqual(2);
        expect(f.regionBottom + f.rows.size).toBe(height);
        expect(f.cursorCol).toBeLessThan(cols);
        expect(f.cursorRow).toBeLessThan(height - 2);
        for (const line of f.rows.values()) expect(width(line)).toBeLessThan(cols);
      }
    }
  }
});

test("a narrow footer preserves the context reading and never confuses it with account quota", () => {
  for (const cols of [24, 40, 80, 130]) {
    const line = footer(
      { name: "test-orchestrator", model: "demo-model", account: "personal", context: 86, connection: "Connected" },
      cols,
    );
    expect(width(line)).toBeLessThan(cols);
    expect(line).toContain("86%");
    expect(line).toContain("● Connected");
  }
  expect(meter(154)).toContain("100%");
  expect(meter(-1)).toContain("0%");
  expect(footer({ name: "a", model: "b" })).not.toContain("0%");
  expect(accountList([{ provider: "claude", name: "sample", tags: ["sample"] }])).toContain("Usage unknown");
});
test("slash menu tracks selections outside the first page", () => {
  const hints = hintFor("attach", "/");
  expect(hints.some((h) => h.value === "/agents")).toBeTrue();
  const shown = composer({
    cols: 80,
    height: 22,
    prompt: "❯ ",
    buffer: "/",
    cursor: 1,
    hintLines: hints.map((_, i) => "item " + i),
    selected: hints.length - 1,
    status: "",
    footer: "",
    placeholder: "",
  });
  expect([...shown.rows.values()]).toContain("item " + (hints.length - 1));
  expect([...shown.rows.values()]).not.toContain("item 0");
  expect(shown.regionBottom).toBeGreaterThanOrEqual(2);
});
test("roster distinguishes waiting, active and paused agents without leaking internal fields", () => {
  const agent = {
    name: "orchestrator",
    mode: "on-demand",
    running: false,
    paused: false,
    queued: 0,
    interrupted: 0,
    failed: 0,
    intervalMinutes: null,
    keyFile: "DO-NOT-SHOW",
  };
  const summary = roster([
    agent,
    { ...agent, name: "ci-agent", mode: "webhook", running: true, queued: 2 },
    { ...agent, name: "reviewer", paused: true, description: "Reviews code" },
    { ...agent, name: "worker-a3227abb0c465f8e", general: true, description: "Fix the login page" },
    { ...agent, name: "infra", running: true, description: "Owns servers", job: { title: "Free up disk space" } },
  ]);
  for (const term of ["orchestrator", "Ready", "Working", "Paused", "Webhook", "2 queued", "Fix the login page", "Free up disk space"])
    expect(summary).toContain(term);
  expect(summary).not.toContain("DO-NOT-SHOW");
  expect(summary).not.toContain("Reviews code");
  expect(help()).toContain("lm attach orchestrator");
});
test("multiple pending approvals and late cancellations never revive a completed turn", () => {
  const state = new TurnActivity();
  state.observe("message.user", "test");
  expect(state.busy).toBeTrue();
  for (const approvalId of ["a", "b", "c"]) state.observe("approval.requested", { approvalId });
  state.observe("approval.resolved", { approvalId: "a" });
  expect(state.busy).toBeFalse();
  state.observe("approval.resolved", { approvalId: "b" });
  expect(state.busy).toBeFalse();
  state.observe("turn.completed", {});
  state.observe("approval.resolved", { approvalId: "c", resolution: "denied" });
  expect(state.busy).toBeFalse();
  state.observe("message.user", "next");
  state.observe("approval.requested", { approvalId: "d" });
  state.observe("approval.resolved", { approvalId: "d" });
  expect(state.busy).toBeTrue();
});

test("only attached footers carry a connection state, including before the first turn", () => {
  const base = { name: "orchestrator", model: "" };
  expect(footer(base)).not.toContain("Connected");
  for (const connection of ["Connecting", "Connected", "Reconnecting"] as const) {
    for (const cols of [24, 40, 80, 120]) {
      const line = footer({ ...base, connection }, cols);
      expect(line).toContain(connection);
      expect(line).not.toContain("Ready");
      expect(width(line)).toBeLessThan(cols);
    }
  }
});

test("attachment reports a disconnect between live sessions and stops reconnecting on detach", async () => {
  const events: string[] = [];
  let opens = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req, server) {
      if (!server.upgrade(req)) return new Response(null, { status: 400 });
    },
    websocket: {
      open(ws) {
        ws.send(JSON.stringify({ type: "live" }));
        if (++opens === 1) ws.close();
      },
      message() {},
    },
  });
  const stream = attach.subscribe({
    base: "http://127.0.0.1:" + server.port, sessionId: "demo", token: "test",
    me: { kind: "user", id: "owner" }, role: "owner",
  }, {
    onEvent: () => events.push("message"),
    onLive: () => events.push("connected"),
    onReconnecting: () => events.push("retry"),
    onClose: () => events.push("closed"),
  });
  try {
    for (let n = 0; n < 150 && events.length < 3; n++) await Bun.sleep(20);
    stream.close();
    for (let n = 0; n < 25 && events.length < 4; n++) await Bun.sleep(20);
    expect(events).toEqual(["connected", "retry", "connected", "closed"]);
  } finally {
    stream.close();
    server.stop(true);
  }
});

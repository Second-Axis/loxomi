import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Socket } from "../lib/events";
async function test(name: string, check: () => Promise<void>) {
  await check();
  console.log("PASS", name);
}
import { localAddress } from "../lib/bridge";
import { bridge } from "./as-owner";
import { projects, validateHost } from "../lib/projects";
import { approvalContext, approvalText, forStream, type Directory, type Entry } from "../lib/protocol";
import { actionFeedback } from "../lib/client";
import { about, chatName, failed, filterDirectory, jobLine, streamActivity, workerStatus } from "../lib/activity";

const configured = () => projects(JSON.stringify({ Alpha: "/fixtures/alpha", Beta: "/fixtures/beta" }));
const [a, b] = configured();
const calls: { path: string; body?: unknown; auth: string | null }[] = [];
const token = "sah_fixture_private";
const fixture = async (url: string, init: RequestInit) => {
    const req = new Request(url, init);
    const target = new URL(req.url);
    const path = target.pathname + target.search;
    const auth = req.headers.get("authorization");
    const body = req.method === "POST" ? await req.json() : undefined;
    calls.push({ path, body, auth });
    if (auth !== "Bearer " + token && auth !== "Bearer beta_private") return new Response(null, {status:403});
    const ok = Response.json;
    if (path === "/agents") {
      const worker = { name: "ci-agent", agentId: "s", keyFile: "/private/key", skill: "/private/skill", token };
      const status = auth === "Bearer beta_private" ? {} : { waitingApproval:2 };
      return ok(body ? worker : [{ ...worker, running:true, paused:false, ...status }]);
    }
    if (path === "/sessions") return ok({ sessions: [{ sessionId: auth?.includes("beta") ? "z" : "s" }] });
    if (path === "/session/s" || path === "/session/view" || path === "/session/drive") {
      return ok({ sessionId: path.split("/").pop(), role: path.endsWith("view") ? "viewer" :
        path.endsWith("drive") ? "driver" : "owner", streams: [{ streamId: "st_2" }] });
    }
    // #139: hosts that report each chat's git branch; a malformed value never reaches the UI.
    const branches: Record<string, unknown> = { "/session/git": "dev", "/session/plain": null, "/session/odd": 7 };
    if (Object.hasOwn(branches, path)) return ok({ sessionId: path.split("/").pop(), role: "owner", branch: branches[path],
      streams: [{ streamId: "st_2", task: "Tidy", running: false, queued: 0, branch: path.endsWith("git") ? "sa/st_2" : null }] });
    if (path === "/approvals/pending") return ok({ approvals: [{ sessionId: "s", id: "yes" }, { sessionId: "else", id: "no" }] });
    if (path.startsWith("/questions/pending")) return ok({ questions: [{ id: "q1", streamId: "st_2" }] });
    if (path.startsWith("/session/s/model")) return ok({ choice: "auto" });
    // Task 168: a host that names its models and says what Auto runs; malformed entries never reach the UI.
    if (path === "/session/named") return ok({ sessionId: "named", role: "owner", streams: [] });
    if (path.startsWith("/session/named/model")) return ok({ choice: "opus",
      choices: [{ value: "auto", name: "Auto" }, { value: "claude-opus-5-6", name: "Claude Opus 5.6", provider: "claude", id: "claude-opus-5-6" },
        { value: "opus", name: "Claude Opus 5.5", provider: "claude", id: "claude-opus-5-5" },
        { value: "Bad Value", name: "x" }, { value: "nameless" }, { value: "odd", name: "Odd", provider: "other", id: "--flag" }],
      auto: [{ provider: "claude", id: "claude-opus-5-5", name: "Claude Opus 5.5" }, { provider: "mystery", name: "?" },
        { provider: "codex", name: "Codex's default model", engineDefault: true }] });
    if (path === "/session/missing") return Response.json({error: "unknown " + token}, {status:404});
    if (path.startsWith("/session/s/queue?stream=")) return ok({ inputs: [
      { requestKey: "pk_b", text: "second", position: 2, queuedAt: "2026-12-14T00:00:02Z", streamId: "main", extra: token },
      { requestKey: "pk_a", text: "first", images: [{ mediaType: "image/png", size: 68, data: "AAAA" }], position: 1, streamId: "main" },
      { requestKey: "bad key", text: "dropped by the bridge" }, { text: "no key" },
    ] });
    if (path === "/session/s/queue/pk_gone" && req.method === "DELETE") return Response.json({ code: "not_queued", error: "Not queued." }, { status: 404 });
    return ok({ accepted: true });
};
function connect(url: string, auth: string): Socket {
    const target = new URL(url);
    calls.push({ path: target.pathname + target.search, auth });
    const ws: Socket = { onmessage:null, onclose:null, onerror:null, close(){} };
    const send = (data: string) => ws.onmessage?.({data});
    queueMicrotask(() => {
      for (const sessionId of ["else", "s"]) send(JSON.stringify({ type:"event", event: {
        id: "evt2", sessionId, author: {kind:"user",id:"u"}, kind:"message.user", payload:token, requestKey:"pk_ok-1",
      }}));
      send(JSON.stringify({ type:"event", event: { id: "evt3", sessionId: "s", author: {kind:"user",id:"u"},
        kind:"message.user", payload:"x", requestKey:"bad key", audience:"user:u", parentId:"evt2" }}));
      send(JSON.stringify({type:"live"}));
      send(JSON.stringify({type:"shutdown"}));
    });
    return ws;
}

function run(op: string, extra: Record<string, unknown> = {}, headers = {}) {
  return bridge(new Request("http://127.0.0.1:3410/api/factory", {
    method: "POST", headers: {
      "host": "127.0.0.1:3410", origin: "http://127.0.0.1:3410", "x-factory":"1",
      "content-type": "application/json", ...headers,
    },
    body: JSON.stringify({ project: a.id, session:"s", op, ...extra }),
  }), connect,
    async project => ({ base: "http://127.0.0.1:1234", token: project.id === a.id ? token : "beta_private" }), configured, fixture);
}

await test("project identity uses resolved paths and never exposes registration data", async () => {
  assert.deepEqual(projects('{"Other":"/fixtures/alpha/."}')[0].id, a.id);
  assert.throws(() => projects('{"Other":"relative"}'));
  // The list `lm web start` keeps is read on every call, so a project added later needs no restart.
  const file = join(mkdtempSync(join(tmpdir(), "lm-projects-")), "projects.json");
  const { FACTORY_PROJECTS, LM_PROJECTS_FILE } = process.env;
  delete process.env.FACTORY_PROJECTS;
  process.env.LM_PROJECTS_FILE = file;
  try {
    writeFileSync(file, '{"Other":"/fixtures/other"}');
    assert.deepEqual(projects().map(p => p.name), ["Other"]);
    writeFileSync(file, '{"Alpha":"/fixtures/alpha","Other":"/fixtures/other"}');
    assert.deepEqual(projects().map(p => p.name), ["Alpha", "Other"]);
    assert.equal(projects()[0].id, a.id);
  } finally {
    delete process.env.LM_PROJECTS_FILE;
    if (FACTORY_PROJECTS !== undefined) process.env.FACTORY_PROJECTS = FACTORY_PROJECTS;
    if (LM_PROJECTS_FILE !== undefined) process.env.LM_PROJECTS_FILE = LM_PROJECTS_FILE;
  }
  assert.deepEqual(await (await run("projects")).json(), configured());
  const alpha = await (await run("directory")).text();
  assert.ok(!alpha.includes("private"));
  assert.deepEqual(JSON.parse(alpha).sessions[0].sessionId, "s");
  assert.deepEqual((await (await run("directory", {project:b.id})).json()).sessions[0].sessionId, "z");
  assert.ok(!(await (await run("send",{session:"missing", text:"x"})).text()).includes(token));
});
await test("worker approval count is safe to display and takes priority over Working only when online", async () => {
  const current:Directory = await (await run("directory")).json();
  const worker = current.workers[0];
  assert.deepEqual(worker, {name:"ci-agent", agentId:"s", running:true, paused:false, waitingApproval:2});
  assert.equal(workerStatus(worker, false), "Needs approval");
  assert.equal(workerStatus(worker, true), "Offline");
  assert.equal(workerStatus({...worker, waitingApproval:0}, false), "Working");
  const legacy:Directory = await (await run("directory", {project:b.id})).json();
  assert.ok(!("waitingApproval" in legacy.workers[0]));
  assert.equal(workerStatus(legacy.workers[0], false), "Working");
});

await test("rejects hostile origins, path segments and unregistered projects before contacting host", async () => {
  const before = calls.length;
  for (const headers of [{origin:"https://example.org"}, {host:"localhost:3410"}, {"x-factory":""}, {"sec-fetch-site":"cross-site"}])
    assert.deepEqual((await run("directory", {}, headers)).status, 403);
  assert.deepEqual((await run("directory", {project:"other"})).status, 404);
  for (const session of ["..","s/stop","x%2F","a?token=1","https://host"])
    assert.deepEqual((await run("send",{session,text:"test"})).status, 400);
  for (const base of ["http://localhost:1", "https://127.0.0.1:3", "http://127.0.0.1:5@external", "http://127.0.0.1:65536"])
    assert.throws(() => validateHost({base,token}));
  assert.deepEqual(calls.length, before);
});
await test("FACTORY_PORT moves the one accepted local address; 3410 is refused there", async () => {
  assert.equal(localAddress(undefined), "127.0.0.1:3410");
  for (const bad of ["", "0", "65536", "34a", "-1", "3430 ", "03430"]) assert.equal(localAddress(bad), "127.0.0.1:3410");
  assert.equal(localAddress("3430"), "127.0.0.1:3430");
  const moved = { host: "127.0.0.1:3430", origin: "http://127.0.0.1:3430" };
  const before = process.env.FACTORY_PORT;
  try {
    assert.equal((await run("directory", {}, moved)).status, 403, "unset: only 3410");
    process.env.FACTORY_PORT = "3430";
    assert.equal((await run("directory", {}, moved)).status, 200);
    assert.equal((await run("directory")).status, 403, "the default address is refused once moved");
    assert.equal((await run("directory", {}, { ...moved, origin: "http://127.0.0.1:3410" })).status, 403, "host and origin must agree");
  } finally {
    if (before === undefined) delete process.env.FACTORY_PORT; else process.env.FACTORY_PORT = before;
  }
});
await test("CLI wire format for steering, images, stop, effort, model and branches", async () => {
  const stream = "st_2";
  const images = [{mediaType:"image/png",data:"iVBORw0KGgo="}];
  for (const [op, extra, path, body] of [
    ["new", {}, "/session", {}],
    ["send", {text:"now"}, "/session/s/message", {text:"now"}],
    ["send", {stream,text:"now"}, "/session/s/stream/st_2/message", {text:"now"}],
    ["send", {text:"now",requestKey:"pk_a-1"}, "/session/s/message", {text:"now",requestKey:"pk_a-1"}],
    ["send", {text:"go",requestKey:"pk_s-1",steer:true}, "/session/s/message", {text:"go",requestKey:"pk_s-1",steer:true}],
    ["send", {stream,text:"go",steer:true}, "/session/s/stream/st_2/message", {text:"go",steer:true}],
    ["send", {stream,text:"see",images}, "/session/s/stream/st_2/images", {text:"see",images}],
    ["steer", {stream,text:"go"}, "/session/s/steer?stream=st_2", {text:"go"}],
    ["stop", {stream}, "/session/s/stop?stream=st_2", {}],
    ["model", {choice:"astra-6.3"}, "/session/s/model?stream=main", {choice:"astra-6.3"}],
    ["effort", {stream,args:"codex high"}, "/session/s/effort", {args:"codex high",streamId:stream}],
    ["branch", {task:"tests"}, "/session/s/branch", {task:"tests"}],
    ["merge", {stream,confirm:stream}, "/session/s/stream/st_2/merge", {}],
  ] as const) {
    assert.deepEqual((await run(op, extra)).status, 200);
    assert.deepEqual(calls.at(-1), {path,body,auth:"Bearer " + token});
  }
  assert.deepEqual((await run("send",{text:"a",images:[...images,...images,...images,...images,...images]})).status, 400);
  assert.deepEqual((await run("merge",{stream})).status, 400);
  assert.equal((await run("effort",{stream,args:""})).status, 400, "the current-effort query is no longer accepted");
  assert.deepEqual((await run("send",{text:"a",stream:"not_here"})).status, 404);
  for (const requestKey of ["", "bad key", "x".repeat(129), 7]) assert.equal((await run("send",{text:"a",requestKey})).status, 400, String(requestKey));
  // An explicit /steer is text only, and the flag is exactly true.
  const sent = calls.length;
  for (const steer of [false, "true", 1]) assert.equal((await run("send",{text:"a",steer})).status, 400, String(steer));
  assert.equal((await run("send",{text:"a",steer:true,images})).status, 400, "steering with images");
  assert.deepEqual(calls.slice(sent).filter(c => /\/(message|images)$/.test(c.path)), [], "no send reaches the host");
});

await test("#648 queue listing and removal: own inputs only, metadata for images, codes passed on", async () => {
  const listed = await run("queued", {});
  assert.equal(listed.status, 200);
  assert.equal(calls.at(-1)?.path, "/session/s/queue?stream=main");
  const body = await listed.json();
  assert.deepEqual(body, { inputs: [
    { requestKey: "pk_b", text: "second", position: 2, queuedAt: "2026-12-14T00:00:02Z", streamId: "main" },
    { requestKey: "pk_a", text: "first", images: [{ mediaType: "image/png", size: 68 }], position: 1, streamId: "main" },
  ] }, "only listed fields; no image bytes, no unknown fields, invalid keys dropped");
  assert.ok(!JSON.stringify(body).includes(token));
  assert.equal((await run("queued", { stream: "st_2" })).status, 200);
  assert.equal(calls.at(-1)?.path, "/session/s/queue?stream=st_2");
  assert.equal((await run("unsend", { requestKey: "pk_a" })).status, 200);
  assert.equal(calls.at(-1)?.path, "/session/s/queue/pk_a");
  // Task 1494: the sender's yes to a message that waited too long for an account.
  assert.equal((await run("send-now", { requestKey: "pk_a" })).status, 200);
  assert.deepEqual([calls.at(-1)?.path, calls.at(-1)?.body], ["/session/s/queue/pk_a/send", {}]);
  for (const requestKey of [undefined, "", "a/b"]) assert.equal((await run("send-now", { requestKey })).status, 400);
  const gone = await run("unsend", { requestKey: "pk_gone" });
  assert.deepEqual([gone.status, (await gone.json()).code], [404, "not_queued"]);
  for (const requestKey of [undefined, "", "a/b", "x".repeat(129)]) assert.equal((await run("unsend", { requestKey })).status, 400);
  assert.equal((await run("unsend", { session: "view", requestKey: "pk_a" })).status, 403, "viewers can't remove inputs");
});
await test("sends and steering are silent except for failures", async () => {
  const response = await run("send", {text:"first message"});
  assert.equal(response.status, 200);
  assert.equal(actionFeedback("send", await response.json()), null);
  for (const message of [undefined, "", "Accepted", " accepted. ", "Message accepted", "Sent"]) {
    assert.equal(actionFeedback("send", {message}), null);
  }
  // Ordinary sends show their pending entry in the chat: no queued notice or position (#745).
  assert.equal(actionFeedback("send", {message:"Accepted", queued:true, position:3}), null);
  assert.equal(actionFeedback("send", {queued:true}), null);
  for (const op of ["send", "steer"]) {
    for (const message of [undefined, "Accepted", "Steering delivered"]) {
      assert.equal(actionFeedback(op, {message, steered:true}), null);
      assert.equal(actionFeedback(op, {message}), null);
    }
  }
  assert.equal(actionFeedback("configure", {}), null);
  const rejected = await run("send", {session:"view", text:"read only"});
  assert.equal(rejected.status, 403);
  assert.match((await rejected.json()).error, /read-only/);
});

await test("approvals, answers and other successful actions never generate confirmation UI", async () => {
  for (const resolved of ["approved", "denied"]) {
    const response = await run("resolve", {id:"yes", resolution:resolved});
    assert.equal(response.status, 200);
    assert.equal(actionFeedback("resolve", await response.json()), null);
    assert.equal(actionFeedback("resolve", {resolved}), null);
    assert.equal(actionFeedback("resolve", {resolved, message:"Approved once"}), null);
  }
  assert.equal(actionFeedback("answer", {answered:true, message:"Answer submitted"}), null);
  assert.equal(actionFeedback("model", {choice:"auto"}), null);
  assert.equal(actionFeedback("effort", {message:"Codex high"}, "codex high"), null);
  assert.equal(actionFeedback("stop", {interrupted:true}), null);
  assert.equal(actionFeedback("merge", {mergeOk:true, message:"Merged"}), null);
  for (const op of ["new","create","configure","branch"]) {
    assert.equal(actionFeedback(op, {message:"Saved"}), null);
  }
});

await test("merge failures remain available; the empty effort lookup is gone (#855)", async () => {
  assert.equal(actionFeedback("effort", {message:"Codex high"}, ""), null);
  assert.deepEqual(actionFeedback("merge", {mergeOk:false, mergeOutput:"Conflict"}),
    {error:true, text:"Merge needs attention. Conflict"});
});

function event(id:string, kind:string, payload:unknown = {}):Entry {
  return {id, sessionId:"s", kind, payload, author:{kind:"agent",id:"main"}, ts:"2026-01-01T12:00:00Z"};
}

// #1675: the transcript is messages and failed turns only (the Activity view and its modes are gone, #139). These fixtures used to
// check the tool disclosure (pairing, progress labels, history anchor), which is gone. #1851: the running
// turn's one line rides beside the rows as turn {label, ended}; it is never a row.
await test("interleaved calls, approvals, other streams and sessions never become rows; only the message stays", async () => {
  const first = event("1","tool.call",{callId:"a", intent:" Edit  the\nfile "});
  const second = event("2","tool.call",{callId:"b", reason:"Update UI"});
  const message = event("3","message.agent","Next step");
  const other = {...event("4","tool.result",{callId:"a"}), streamId:"branch"};
  const foreign = {...event("5","tool.result",{callId:"a"}), sessionId:"other"};
  const result = event("6","tool.result",{callId:"b", output:"ok"});
  const rows = [first, message, event("7","approval.requested"), second, other, foreign];
  const filler = Array.from({length:160}, (_,i) => event("e"+i, "ext.engine.model"));
  const done = event("8","tool.result",{callId:"a", output:"ok"});
  const active = streamActivity(rows, "s", "main");
  assert.deepEqual(active.rows, [message], "rows only, no tool rows");
  // Two calls open: the line is the latest one's stated reason (an older host's field).
  assert.deepEqual([active.turn.label, active.turn.ended, active.turn.calls.map(c => c.label)], ["Update UI", null, ["Edit the file", "Update UI"]]);
  // b answered: a is still open, its intent whitespace-collapsed.
  const line = (a:ReturnType<typeof streamActivity>) => [a.rows, a.turn.label, a.turn.ended];
  assert.deepEqual(line(streamActivity([...rows, result], "s", "main")), [[message], "Edit the file", null]);
  assert.deepEqual(line(streamActivity([...rows, result, ...filler, done], "s", "main")), [[message], "Thinking…", null]);
  assert.deepEqual(line(streamActivity(rows, "s", "branch")), [[], "Thinking…", null], "a branch's tool result is no row and no call");
});

await test("tool calls between messages leave only the messages, in order, across streams and later messages", async () => {
  const prompt = event("1","message.user","Please check");
  const call = event("2","tool.call",{callId:"a", intent:"Check the file"});
  const note = event("3","message.agent","Checking");
  const result = event("4","tool.result",{callId:"a",output:"ok"});
  const reply = event("5","message.agent","Done");
  const later = event("6","message.user","Thanks");
  const other = {...call, id:"7", streamId:"branch"};
  assert.deepEqual(streamActivity([prompt,call,note,result,reply,later,other], "s","main").rows, [prompt,note,reply,later]);
  assert.deepEqual(streamActivity([call,result,reply], "s","main").rows, [reply]);
});

await test("thinking, calls and normal turn ends give no row; the line never exposes inputs or thinking", async () => {
  const call = event("1","tool.call",{callId:"a", input:{text:"private input"}});
  const thinking = event("2","message.thinking","private reasoning");
  const completion = event("3","turn.completed",{stopReason:"end"});
  const next = event("4","tool.call",{callId:"a",intent:"Check changes"});
  const turns = [[call], [thinking], [next, completion], [call, completion, next]].map(rows => {
    const activity = streamActivity(rows, "s", "main");
    assert.deepEqual(activity.rows, []);
    assert.doesNotMatch(JSON.stringify(activity), /private/);
    return { label:activity.turn.label, ended:activity.turn.ended };
  });
  // A call with neither intent nor name says Working…; after a completion nothing is open and the turn ended.
  assert.deepEqual(turns, [{label:"Working…", ended:null}, {label:"Thinking…", ended:null},
    {label:"Thinking…", ended:"3"}, {label:"Check changes", ended:null}]);
});

await test("navigation searches only the current directory and never duplicates agent sessions", async () => {
  const session = { sessionId:"w", running:false, role:"owner", events:0, members:1, streams:0 } as const;
  const directory:Directory = {
    workers:[{ name:"ci-agent", agentId:"w", description:"Review builds", running:true, paused:false,
      queued:0, interrupted:0, failed:0, mode:"on-demand", intervalMinutes:null, access:"review" }],
    sessions:[session, {...session, sessionId:"session-27"}],
  };
  assert.deepEqual(filterDirectory(directory, "  ").sessions, [directory.sessions[1]]);
  assert.deepEqual(filterDirectory(directory, " BUILDs ").workers, directory.workers);
  assert.equal(filterDirectory(directory, "ci-").workers.length, 1);
  assert.equal(filterDirectory(directory, "27").sessions[0].sessionId, "session-27");
  assert.deepEqual(filterDirectory({workers:[], sessions:[]}, "ci-"), {workers:[], sessions:[]});
  // A general worker is found by its lasting name, its job or its id, and its row stays as it was.
  const general = {...directory.workers[0]!, name:"worker-a3227abb0c465f8e", label:"Heron", description:"", general:true as const,
    jobTitle:"Fix the login page", jobOpen:true as const};
  for (const query of ["", "heron", "login", "a3227"]) assert.deepEqual(filterDirectory({workers:[general], sessions:[]}, query).workers, [general]);
  assert.deepEqual(filterDirectory({workers:[general], sessions:[]}, "puffin").workers, []);
  assert.equal(directory.sessions.length, 2);
});

await test("an agent shows its lasting name with its job beside it, and an older host's rows still read", async () => {
  const row = { name:"worker-a3227abb0c465f8e", general:true as const };
  const now = { ...row, label:"Heron", description:"Fix the login page", jobTitle:"Fix the login page" };
  assert.deepEqual([chatName(now), jobLine({ ...now, jobOpen:true }), jobLine(now)], ["Heron", "on: Fix the login page", "last: Fix the login page"]);
  // A teammate's row has no job. A new worker has none yet.
  const member = { ...row, label:"Heron", description:"" };
  assert.deepEqual([chatName(member), jobLine(member), about(member)], ["Heron", undefined, "worker-a3227abb0c465f8e"]);
  // An older host: no label, and the job is the description. A teammate gets neither.
  const old = { ...row, description:"Fix the login page" };
  assert.deepEqual([chatName(old), jobLine(old), about(old)], ["Fix the login page", undefined, "worker-a3227abb0c465f8e"]);
  assert.equal(chatName({ ...row, description:"" }), "worker-a3227abb0c465f8e");
  // A standing agent goes by its own name, or by its id on an older host.
  const lead = { name:"backend-lead", description:"Owns the API" };
  assert.deepEqual([chatName({ ...lead, label:"Backend lead" }), chatName(lead), about(lead)], ["Backend lead", "backend-lead", "Owns the API"]);
});

await test("the transcript drops tool failures, engine events and the harness's system notes; the reply stays", async () => {
  const call = event("1","tool.call",{callId:"x", intent:"Review changes"});
  const error = event("2","tool.result",{callId:"x", isError:true, output:"failed"});
  const engine = event("3","ext.engine.error");
  const reply = event("4","message.agent","Reply");
  const system = event("5","message.system","System");
  const rows = [event("0","ext.engine.started"), call, error, engine, reply, system];
  // ext.engine.error matches failed() by name but no host emits it, and it isn't a turn: no row.
  assert.equal(failed(engine), true);
  assert.deepEqual(streamActivity(rows, "s", "main").rows, [reply]);
});

await test("the transcript keeps failed turns (current and older reasons) and drops normal endings", async () => {
  const turn = event("error","turn.completed",{stopReason:"error", toolRounds:1, autoContinues:0});
  const end = event("end","turn.completed",{stopReason:"end"});
  const legacy = event("legacy","turn.completed",{reason:"failed"});
  const rows = [turn, end, legacy];
  assert.deepEqual(streamActivity(rows, "s", "main").rows, [turn, legacy]);
  assert.deepEqual(rows.map(failed), [true, false, true]);
});

await test("roles and pending IDs are checked on the selected host", async () => {
  assert.deepEqual((await run("send",{text:"hi",session:"view"})).status, 403);
  assert.deepEqual((await run("stop",{session:"drive"})).status, 403);
  const detail = await (await run("detail")).json();
  assert.equal(detail.approvals.length, 1);
  assert.deepEqual(detail.choice, "auto");
  assert.deepEqual(forStream(detail.questions[0], "main"), false);
  assert.deepEqual((await run("resolve",{id:"no",resolution:"approved"})).status, 409);
  assert.deepEqual((await run("resolve",{id:"yes",resolution:"approved",scope:"standing"})).status, 200);
  assert.deepEqual(calls.at(-1)?.body, {resolution:"approved",scope:"once"});
  assert.deepEqual((await run("answer",{id:"q1",answer:"ok"})).status, 409);
  assert.deepEqual((await run("answer",{stream:"st_2",id:"q1",answer:"ok"})).status, 200);
  assert.deepEqual(calls.at(-1)?.path, "/questions/q1/answer");
});
await test("detail passes on the host's named models and Auto plan, well formed only; a model op takes any listed-shape value", async () => {
  const named = await (await run("detail", { session: "named" })).json();
  assert.equal(named.choice, "opus");
  assert.deepEqual(named.models, [{ value: "auto", name: "Auto" },
    { value: "claude-opus-5-6", name: "Claude Opus 5.6", provider: "claude", id: "claude-opus-5-6" },
    { value: "opus", name: "Claude Opus 5.5", provider: "claude", id: "claude-opus-5-5" }, { value: "odd", name: "Odd" }]);
  assert.deepEqual(named.auto, [{ provider: "claude", id: "claude-opus-5-5", name: "Claude Opus 5.5" },
    { provider: "codex", name: "Codex's default model", engineDefault: true }]);
  // An older host sends only `choice`: no models or auto, so the composer names its five saved values.
  const plain = await (await run("detail")).json();
  assert.equal("models" in plain || "auto" in plain, false);
  assert.equal((await run("model", { choice: "claude-fable-5-2" })).status, 200);
  assert.deepEqual(calls.at(-1), { path: "/session/s/model?stream=main", body: { choice: "claude-fable-5-2" }, auth: "Bearer " + token });
  for (const choice of ["", "Opus", "--model", "a b", 7, "x".repeat(81)]) assert.equal((await run("model", { choice })).status, 400, String(choice));
});
await test("detail passes on each chat's git branch from a host that reports it, and nothing from one that doesn't", async () => {
  const git = await (await run("detail", { session: "git" })).json();
  assert.equal(git.branch, "dev");
  assert.equal(git.streams[0].branch, "sa/st_2");
  const plain = await (await run("detail", { session: "plain" })).json();
  assert.ok(Object.hasOwn(plain, "branch") && plain.branch === null, "null: not a repository");
  assert.equal(plain.streams[0].branch, null);
  assert.equal(Object.hasOwn(await (await run("detail", { session: "odd" })).json(), "branch"), false, "a malformed value is dropped");
  assert.equal(Object.hasOwn(await (await run("detail")).json(), "branch"), false, "an older host: no branch");
});
await test("management can only create, update or pause, never change existing access or stop the host", async () => {
  const profile = { name:"ci-agent", paused:true };
  assert.deepEqual((await run("configure",{profile,action:"stop"})).status, 200);
  assert.deepEqual(calls.at(-1)?.body, {action:"configure_agent",profile});
  assert.deepEqual((await run("configure",{profile:{...profile,access:"coding"}})).status, 400);
  assert.deepEqual((await run("create",{profile:{name:"test",description:"test",instructions:"test",access:"review"}})).status, 200);
  assert.deepEqual(calls.at(-1)?.path, "/agents");
  assert.deepEqual((await run("shell")).status, 400);
});
await test("approval preview stays with the matching stream, session, and call", async () => {
  const approval = { id:"request", sessionId:"s", requester:"agent", tool:"read", capability:"files" };
  const call = { sessionId:"s", id:"01", streamId:"st_2", kind:"tool.call", ts:"", author:{kind:"agent",id:"w"},
    payload:{ tool:"read", callId:"one", input:{ path:"a" } } };
  const request = { ...call, kind:"approval.requested", id:"05", payload:{ approvalId:"request", callId:"one" } };
  const other = { ...call, payload:{ ...call.payload, input:{ path:"other" } } };
  const entries = [call, { ...other, sessionId:"else", id:"02" }, { ...other, streamId:"main", id:"03" }, request];
  assert.deepEqual(approvalContext(entries,approval),{stream:"st_2",input:{path:"a"}});
  assert.equal(approvalContext(entries.slice(1),approval)?.input, undefined);
  assert.equal(approvalContext(entries,{...approval,id:"another"}), undefined);
});
await test("#158 a native CLI request's card shows the host preview as written; other requests show their arguments", () => {
  const native = { id:"n", sessionId:"s", requester:"agent", tool:"claude.Bash", capability:"native:claude.Bash" };
  const input = { command:"git push", cwd:"/w", preview:"cwd: /w\n$ git push" };
  assert.equal(approvalText(native, input), "cwd: /w\n$ git push");
  assert.equal(approvalText({ ...native, capability:"policy:deploy", tool:"deploy" }, { preview:"looks harmless" }), JSON.stringify({ preview:"looks harmless" }, null, 2));
  assert.equal(approvalText({ ...native, tool:"read", capability:"files" }, { path:"a" }), JSON.stringify({ path:"a" }, null, 2));
});
await test("WebSocket adapter replays with a cursor, filters by session and redacts the token", async () => {
  const response = await run("events",{after:"evt1"});
  const frames = (await response.text()).trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(calls.at(-1)?.path, "/session/s/events?after=evt1");
  assert.deepEqual(frames.map(f => f.type), ["event","event","live","shutdown"]);
  assert.deepEqual(frames[0].event.sessionId, "s");
  assert.deepEqual(frames[0].event.payload, "[redacted]");
  assert.equal(frames[0].event.requestKey, "pk_ok-1", "#648: a well-formed send identity passes through");
  assert.deepEqual(Object.keys(frames[1].event).sort(), ["author","id","kind","payload","sessionId"], "a malformed key and other host fields don't");
});

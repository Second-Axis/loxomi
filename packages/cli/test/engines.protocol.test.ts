import { CLAUDE_FOLDER } from "./claudeFolder";
import { expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { EngineCut, type Attempt } from "@secondaxis/core";
import { Claude, nativeStep } from "../src/claude";
import { Codex, codexWorkdir } from "../src/codex";
import { Subscriptions } from "../src/subscriptions";
import { Accounts } from "../src/accounts";
import { lastErrors, QUIET } from "../src/protocol";

/** Only a real hang reaches it: a busy Mac runs these tests many times slower (task 1239). */
setDefaultTimeout(60_000);

function fixture(program: string) {
  const root = mkdtempSync(join(tmpdir(), "loxomi-fake-"));
  const bin = join(root, "cli");
  writeFileSync(bin, "#!/usr/bin/env bun\nconst send = (x) => console.log(JSON.stringify(x));\n" + CLAUDE_FOLDER + program, {
    mode: 0o700,
  });
  const store = new Accounts(root);
  const text: string[] = [],
    tools: string[] = [],
    quotas: number[] = [];
  const turn: Attempt = {
    account: { name: "demo", provider: "codex", tags: [] },
    cwd: root,
    prompt: "test",
    instructions: "test",
    tools: [{ name: "read", inputSchema: { type: "object" }, description: "test" }],
    signal: AbortSignal.timeout(5000),
    async call(c) {
      tools.push(c.tool);
      return "observed";
    },
    text(s) {
      text.push(s);
    },
    usage() {},
    quota(q) {
      quotas.push(q.used);
    },
  };
  return { bin, store, turn, text, tools, quotas };
}
const codexProgram = `
let resumed = false, readOnly = false;
for await (const line of console) {
 const m=JSON.parse(line);
 const reply=result=>send({id:m.id,result});
 if (m.method==="thread/start" || m.method==="thread/resume") readOnly = m.params.sandbox==="read-only";
 // Every turn states its shell access: none on a coordination turn, the local environment on a native one.
 const env = m.params?.environments;
 if (m.method==="turn/start" && !(readOnly ? Array.isArray(env) && !env.length : env?.length===1 && env[0].environmentId==="local" &&
   Object.keys(env[0]).length===2 && require("node:fs").realpathSync(env[0].cwd)===process.cwd())) process.exit(5);
 if (m.method==="initialize") reply({});
 if (m.method==="account/read") reply({account:{type:"chatgpt"}});
 if (m.method==="account/rateLimits/read") reply({rateLimits:{primary:{usedPercent:18}}});
 if (m.method==="model/list") reply({data:[{model:"supported",isDefault:true}]});
 if (m.method==="thread/start"){
   if(m.params.dynamicTools.some(t=>t.deferLoading&&!t.namespace)) {
     send({id:m.id,error:{message:"deferred dynamic tool must include a namespace"}});continue;
   }
   if(m.params.model==="unsupported"){send({id:m.id,error:{message:"model_not_found"}});continue;}
   if(m.params.sandbox!=="read-only"||m.params.dynamicTools[0].name!=="loxomi_read")process.exit(2);
   reply({model:m.params.model,thread:{id:"thread"}});
 }
 if (m.method==="thread/resume"){
   if (m.params.threadId!=="thread") process.exit(3);
   resumed = true;
   reply({model:m.params.model,thread:{id:m.params.threadId}});
 }
 if (m.method==="turn/start"){
   reply({turn:{id:"turn"}});
   if(m.params.input[0].text==="oversized"){
     send({method:"turn/completed",params:{threadId:"thread",turn:{
       id:"turn",status:"failed",error:{codexErrorInfo:"contextWindowExceeded"}
     }}});
     continue;
   }
   if(resumed) send({method:"item/completed",params:{threadId:"thread",item:{type:"contextCompaction"}}});
   send({method:"item/tool/call",id:201,params:{threadId:"thread",tool:"loxomi_read",arguments:{path:"file"},callId:"call"}});
 }
 if(m.id===201 && m.result) {
   const text=(resumed?"resumed ":"")+m.result.contentItems[0].text;
   send({method:"item/completed",params:{threadId:"thread",item:{type:"agentMessage",text}}});
   send({method:"turn/completed",params:{threadId:"thread",turn:{id:"turn",status:"completed"}}});
 }
}`;
test("changed instructions go into a Codex thread before its turn starts, and an older Codex gets a new thread", async () => {
  const run = async (knows: boolean, changed: boolean) => {
    const f = fixture(codexProgram.replace('if (m.method==="thread/resume"){', `if (m.method==="thread/inject_items"){
      if (!${knows}) { send({id:m.id,error:{code:-32600,message:"Invalid request: unknown variant"}}); continue; }
      send({method:"item/completed",params:{threadId:"thread",item:{type:"agentMessage",text:JSON.stringify(m.params)}}});
      reply({});
    }
    $&`));
    let shortened = 0;
    const end = await new Codex(f.store, f.bin).run({ ...f.turn, instructions: "NEW RULE", resume: "thread", ...(changed ? { changed: true as const } : {}), compacted: () => { shortened++; } });
    return { end, text: f.text, shortened };
  };
  const told = await run(true, true);
  expect(told.end).toEqual({ outcome: "end", session: "thread" });
  expect(told.text[1]).toBe("resumed observed");
  const { threadId, items } = JSON.parse(told.text[0]!);
  expect([threadId, items.length, items[0].type, items[0].role]).toEqual(["thread", 1, "message", "developer"]);
  expect(items[0].content[0].text).toMatch(/^These instructions from LM replace all earlier ones[^]*NEW RULE$/);
  // The thread was shortened during the turn, and LM hears about it.
  expect(told.shortened).toBe(1);
  // Nothing is said twice to a thread that knows it, whatever the version.
  expect((await run(false, false)).text).toEqual(["resumed observed"]);
  expect(await run(false, true)).toEqual({ end: { outcome: "resume" }, text: [], shortened: 0 });
});
test("Codex usage counts fresh samples once across resume and stream retries", async () => {
  // A resume emits the previous turn's last sample before turn/start.
  // A retry can also re-emit the same cumulative usage within the new turn.
  const f = fixture(`
    function sample(turnId, totalTokens) {
      const last = { inputTokens: 200, cachedInputTokens: 150, outputTokens: 10, totalTokens: 210 };
      const tokenUsage = { last, total: { totalTokens }, modelContextWindow: 8000 };
      send({ method: "thread/tokenUsage/updated", params: { threadId: "thread", turnId, tokenUsage } });
    }
  ` + codexProgram
    .replace('reply({model:m.params.model,thread:{id:m.params.threadId}});', '$& sample("old", 210);')
    .replace('reply({turn:{id:"turn"}});', `
      $&
      sample("turn", 420);
      sample("old", 210);
      sample("turn", 420);
      sample("turn", 630);
    `));
  const usage: unknown[] = [];
  await new Codex(f.store, f.bin).run({ ...f.turn, resume: "thread", usage: value => usage.push(value) });
  // Each report holds the turn so far. The size of the conversation is the last request's.
  const after = (n: number) => ({ inputTokens: n * 200, cachedInputTokens: n * 150, outputTokens: n * 10, context: 210, window: 8000 });
  expect(usage).toEqual([after(1), after(2)]);
  expect(f.text).toEqual(["resumed observed"]);
});

// Simulate a quiet native tool without making a test take three minutes.
const quietCommand = codexProgram.replace('m.params.sandbox!=="read-only"||', "").replace('reply({turn:{id:"turn"}});', `
  reply({turn:{id:"turn"}});
  send({method:"item/started",params:{threadId:"thread",item:{type:"commandExecution",id:"cmd"}}});
  await Bun.sleep(150);
  send({method:"item/completed",params:{threadId:"thread",item:{type:"commandExecution",id:"cmd"}}});
`);

test("a quiet Codex command can outlive the CLI idle timer", async () => {
  const f = fixture(quietCommand);
  const schedule = globalThis.setTimeout;
  let ticks = 0;
  let active = false;
  const timer = spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms: number, ...args: unknown[]) =>
    active && ms === QUIET.everyMs
      ? schedule(() => { ticks++; fn(); }, 15)
      : schedule(fn, ms, ...args)) as typeof setTimeout);
  try {
    f.turn.nativeTools = {
      async confirm() { return false; },
      trace(_, __, phase) { active = phase === "started"; },
    };
    expect((await new Codex(f.store, f.bin).run(f.turn)).outcome).toBe("end");
    expect(ticks).toBeGreaterThan(0);
    expect(f.tools).toEqual(["read"]);
  } finally {
    timer.mockRestore();
  }
});

test("owner cancellation still interrupts a quiet Codex command", async () => {
  const f = fixture(quietCommand);
  const cancel = new AbortController();
  f.turn.signal = cancel.signal;
  f.turn.nativeTools = {
    async confirm() { return false; },
    trace(_, __, phase) { if (phase === "started") cancel.abort(); },
  };
  expect((await new Codex(f.store, f.bin).run(f.turn)).outcome).toBe("aborted");
  expect(f.tools).toEqual([]);
});

test("Codex JSON-RPC falls back only before work, tool replies return to the same thread", async () => {
  const f = fixture(codexProgram);
  expect(await new Codex(f.store, f.bin, "unsupported", ["default"]).run(f.turn)).toEqual({
    outcome: "end",
    session: "thread",
  });
  expect(f.tools).toEqual(["read"]);
  expect(f.text).toEqual(["observed"]);
  expect(f.quotas).toEqual([18, 18]);
});
for (const accepted of [true, false]) {
  test("Codex keeps tool data separate from " + (accepted ? "accepted" : "rejected") + " steering", async () => {
    const f = fixture(codexProgram.replace("if(m.id===201 && m.result)", `
      if(m.method==="turn/steer"){
        if(m.params.threadId!=="thread" || m.params.expectedTurnId!=="turn" ||
            m.params.input[0].text!=="correction") process.exit(5);
        globalThis.sawSteer=true;
        if (${accepted}) reply({turnId:"turn"});
        else send({id:m.id,error:{message:"turn mismatch"}});
      }
      if(m.id===201 && m.result && globalThis.sawSteer)`));
    let count = 0;
    f.turn.previewSteering = () => ({ text: "correction", accept: () => { count++; } });
    f.turn.call = async () => '{"answer":42}';
    expect(await new Codex(f.store, f.bin).run(f.turn)).toEqual({ outcome: "end", session: "thread" });
    expect(f.text).toEqual(['{"answer":42}']);
    expect(count).toBe(accepted ? 1 : 0);
  });
}
test("Codex accepts a new delegate-only thread with future owner override tools", async () => {
  const f = fixture(codexProgram);
  f.turn.deferredTools = [{ name: "bash", description: "shell", inputSchema: { type: "object" } }];
  expect(await new Codex(f.store, f.bin).run(f.turn)).toEqual({ outcome: "end", session: "thread" });
});

test("Codex blocks non-subscription auth before a turn", async () => {
  const f = fixture(codexProgram.replace('"chatgpt"', '"apiKey"'));
  expect((await new Codex(f.store, f.bin).run(f.turn)).outcome).toBe("auth");
  expect(f.tools).toEqual([]);
});
test("Codex preserves the thread when a turn exceeds the context window", async () => {
  const f = fixture(codexProgram);
  const codex = new Codex(f.store, f.bin);
  expect(await codex.run({ ...f.turn, prompt: "oversized" })).toEqual({ outcome: "context", session: "thread" });
  expect(await codex.run({ ...f.turn, resume: "thread" }))
    .toEqual({ outcome: "end", session: "thread" });
  expect(f.text).toEqual(["resumed observed"]);
});
test("Claude Code keeps the initialized session through a context error and resumes after compaction", async () => {
  const f = fixture(`
    for await (const line of console) {
      const resume = process.argv.indexOf("--resume");
      send({type:"system",subtype:"init",session_id:"native"});
      if (resume < 0) {
        send({type:"result",is_error:true,result:"Prompt is too long"});
      } else {
        if(process.argv[resume+1]!=="native" || JSON.parse(line).session_id!=="native") process.exit(2);
        send({type:"system",subtype:"compact_boundary",session_id:"native"});
        send({type:"result",subtype:"success",session_id:"native",result:"ok"});
      }
      break;
    }`);
  f.store.token = async () => "dummy-value";
  const claude = new Claude(f.store, f.bin);
  expect(await claude.run(f.turn)).toEqual({ outcome: "context", session: "native" });
  expect(await claude.run({ ...f.turn, resume: "native" })).toEqual({ outcome: "end", session: "native" });
});
test("Claude preserves the native session when the first turn is interrupted after init", async () => {
  const f = fixture(`for await (const line of console) {
    send({type:"system",subtype:"init",session_id:"native",model:"test"});
    send({type:"assistant",message:{content:[]}});
  }`);
  f.store.token = async () => "dummy-value";
  const stop = new AbortController();
  const result = await new Claude(f.store, f.bin).run({
    ...f.turn, signal: stop.signal, model: () => stop.abort(),
  });
  expect(result).toEqual({ outcome: "aborted", session: "native" });
});
test("Codex detects exhausted account before thread creation", async () => {
  const f = fixture(codexProgram.replace("usedPercent:18", "usedPercent:100"));
  expect((await new Codex(f.store, f.bin).run(f.turn)).outcome).toBe("limit");
  expect(f.tools).toEqual([]);
});
test("Claude stream-json only exposes authenticated Loxomi tools, scrubs token and reports limit", async () => {
  const f = fixture(`
    for await(const line of console){
      if(!JSON.parse(line).message.content)process.exit(1);
      const arg=process.argv[process.argv.indexOf("--mcp-config")+1];
      const server=(await Bun.file(arg).json()).mcpServers.loxomi;
      const post=(body,headers={})=>fetch(server.url,{method:"POST",headers,body:JSON.stringify({id:1,...body})});
      if((await post({method:"tools/list"})).status!==403)process.exit(2);
      const result=await (await post({method:"tools/call",params:{name:"read",arguments:{}}},server.headers)).json();
      send({type:"assistant",message:{content:[{type:"text",text:result.result.content[0].text+" "+require("fs").readFileSync(Number(process.env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR),"utf8")}]}});
      send({type:"rate_limit_event",rate_limit_info:{status:"rejected",resetsAt:5500}});
      send({type:"result",is_error:true,result:"usage limit"});
      break;
    }`);
  f.store.token = async () => "dummy-value";
  expect((await new Claude(f.store, f.bin).run(f.turn)).outcome).toBe("limit");
  expect(f.text).toEqual(["observed [redacted]"]);
  expect(f.tools).toEqual(["read"]);
  expect(f.quotas).toEqual([100]);
});

test("device login, subscription detection and inference share the Loxomi-local Codex CLI", async () => {
  const f = fixture(`
if (process.argv.slice(2).join(" ") === "login status") {
  console.log("Logged in using ChatGPT");
  process.exit(0);
}
${codexProgram}`);
  expect(f.store.codexBinary).toBe("codex");
  const dir = join(f.store.root, "runtime", "node_modules", ".bin");
  mkdirSync(dir, { recursive: true });
  symlinkSync(f.bin, join(dir, "codex"));
  expect(f.store.codexBinary).toBe(join(dir, "codex"));
  expect((await new Subscriptions(f.store).accounts()).map((a) => a.name)).toEqual(["codex-local"]);
  expect((await new Codex(f.store).run(f.turn)).outcome).toBe("end");
  expect(f.tools).toEqual(["read"]);
});

function benchmarkCodex(networkAccess: boolean) {
  const f = fixture(`
    for (const flag of ["sandbox_workspace_write.network_access=false","sandbox_workspace_write.writable_roots=[]",
      'web_search="disabled"',"mcp_servers.demo.enabled=false","hooks","plugins","apps","memories"]) {
      if(!process.argv.includes(flag)) process.exit(1);
    }
    for await (const line of console) {
      const {method,params:p,id,result}=JSON.parse(line);
      const reply=result=>send({id,result});
      if(method==="initialize") reply({});
      if(method==="account/read") reply({account:{type:"chatgpt"}});
      if(method==="account/rateLimits/read") reply({});
      if(method==="model/list") reply({data:[{model:"supported",isDefault:true}]});
      if(method==="thread/start" || method==="thread/resume"){
        if(p.sandbox!=="workspace-write" || p.approvalPolicy!=="never" || "environments" in p) process.exit(2);
        if(method==="thread/start" && p.dynamicTools[0].name!=="loxomi_factory_task") process.exit(3);
        if(method==="thread/resume" && p.threadId!=="thread") process.exit(4);
        reply({model:p.model,thread:{id:"thread"},approvalPolicy:"never",
          sandbox:{type:"workspaceWrite",networkAccess:${networkAccess},writableRoots:[]}});
      }
      if(method==="turn/start"){
        reply({turn:{id:"turn"}});
        send({method:"item/started",params:{threadId:"thread",item:{type:"fileChange",id:"file"}}});
        send({method:"item/fileChange/requestApproval",id:200,params:{threadId:"thread",turnId:"turn",itemId:"file"}});
      }
      if(id===200 && result?.decision==="decline")
        send({method:"item/tool/call",id:201,params:{threadId:"thread",tool:"loxomi_factory_task",arguments:{task:1},callId:"call"}});
      if(id===201 && result?.success)
        send({method:"turn/completed",params:{threadId:"thread",turn:{id:"turn",status:"completed"}}});
    }`);
  const home = f.store.home("demo");
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "config.toml"), "[mcp_servers.demo]\nenabled=true\n");
  const traces: string[] = [];
  f.turn.tools = [{ name: "factory_task", description: "Queue", inputSchema: {} }];
  f.turn.nativeTools = {
    benchmark: true,
    async confirm() { throw new Error("unexpected prompt"); },
    trace(_, tool) { traces.push(tool); },
  };
  return { ...f, traces, codex: new Codex(f.store, f.bin) };
}

test("native Codex benchmark uses offline workspace-write on start and resume, without an approval relay", async () => {
  const f = benchmarkCodex(false);
  expect((await f.codex.run(f.turn)).outcome).toBe("end");
  expect((await f.codex.run({ ...f.turn, resume: "thread" })).outcome).toBe("end");
  expect(f.tools).toEqual(["factory_task", "factory_task"]);
  expect(f.traces).toEqual(["codex.fileChange", "codex.fileChange"]);
});

test.skipIf(process.platform !== "darwin")("both engines get the guard for kill, pkill and killall with an agent's own shell only (task 504)", async () => {
  const names = ["BASH_ENV", "LOXOMI_BUN", "LOXOMI_GUARD", "LOXOMI_JOB", "LOXOMI_SHELLS", "ZDOTDIR"];
  const claude = fixture(`
for await (const line of console) {
  send({ type: "system", subtype: "init", session_id: "s" });
  send({ type: "result", subtype: "success", session_id: "s", result: JSON.stringify({ path: process.env.PATH, names: Object.keys(process.env).filter(k => /^(LOXOMI_(?!AGENT)|ZDOTDIR|BASH_ENV)/.test(k)).sort() }) });
  break;
}`);
  claude.turn.account = { name: "demo", provider: "claude", tags: [] };
  claude.store.token = async () => "fake-oauth";
  const codex = fixture(`require("node:fs").writeFileSync(__dirname + "/args.json", JSON.stringify(process.argv));\n` + codexProgram);
  const tools = { job: "session-1", async confirm() { return false; }, trace() {} };
  for (const nativeTools of [tools, undefined, { ...tools, benchmark: true }]) {
    for (const { turn } of [claude, codex]) if (nativeTools) turn.nativeTools = nativeTools; else delete turn.nativeTools;
    await new Claude(claude.store, claude.bin).run(claude.turn);
    await new Codex(codex.store, codex.bin).run(codex.turn).catch(() => {});
    const seen = JSON.parse(claude.text.at(-1)!) as { path: string; names: string[] }, on = nativeTools === tools;
    expect(seen.names).toEqual(on ? names : []);
    expect(seen.path.split(":")[0]!.endsWith("/shell-guard/bin")).toBe(on);
    // Codex builds its shells' environment itself. PATH stays as the person's own settings make it.
    const args = JSON.parse(readFileSync(join(codex.turn.cwd, "args.json"), "utf8")) as string[];
    expect(args.flatMap(a => /^shell_environment_policy\.set\.(\w+)="[^"]+"$/.exec(a)?.[1] ?? []).sort()).toEqual(on ? names : []);
  }
});

test("native Claude benchmark keeps the CLI's coding tools, sandboxed offline, with no prompts or user settings", async () => {
  const f = fixture(`
for await (const line of console) {
  send({ type: "system", subtype: "init", session_id: "s" });
  send({ type: "result", subtype: "success", session_id: "s", result: JSON.stringify(process.argv.slice(2)) });
  break;
}`);
  f.turn.account = { name: "demo", provider: "claude", tags: [] };
  f.store.token = async () => "fake-oauth";
  f.turn.nativeTools = { benchmark: true, async confirm() { throw new Error("unexpected prompt"); }, trace() {} };
  expect((await new Claude(f.store, f.bin).run(f.turn)).outcome).toBe("end");
  const args = JSON.parse(f.text.at(-1)!) as string[];
  const flag = (name: string) => args[args.indexOf(name) + 1]!;
  expect(flag("--tools").split(",")).toEqual(expect.arrayContaining(["Bash", "Edit", "Read", "Task", "Write"]));
  for (const tool of ["WebFetch", "WebSearch", "SendMessage"]) expect(flag("--tools").split(",")).not.toContain(tool);
  expect(flag("--allowedTools").split(",")).toContain("mcp__loxomi");
  expect(flag("--permission-mode")).toBe("dontAsk");
  expect(flag("--setting-sources")).toBe("");
  expect(args).not.toContain("--permission-prompt-tool=stdio");
  expect(JSON.parse(flag("--settings")).sandbox).toMatchObject({
    enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false, network: { allowedDomains: [] },
  });
});

const claudeTurns = (events: string) => {
  const f = fixture(`
const done = (result) => send({ type: "result", subtype: "success", session_id: "s", result });
const init = () => send({ type: "system", subtype: "init", session_id: "s" });
const tasks = (...ids) => send({ type: "system", subtype: "background_tasks_changed", tasks: ids.map(task_id => ({ task_id, task_type: "local_bash" })) });
const finished = (task_id) => send({ type: "system", subtype: "task_notification", task_id, status: "completed" });
const tool = (id) => send({ type: "assistant", message: { content: [{ type: "tool_use", id, name: "Bash", input: {} }] } });
const toolDone = (id) => send({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] } });
for await (const line of console) {
  init();
  ${events}
}`);
  f.turn.account = { name: "demo", provider: "claude", tags: [] };
  f.store.token = async () => "fake-oauth";
  f.turn.nativeTools = { async confirm() { return false; }, trace() {} };
  return f;
};

test("Claude Code stays open until its background work ends and it has answered", async () => {
  const f = claudeTurns(`
  tasks("one", "two"); done("waiting for both");
  await Bun.sleep(100); finished("one"); tasks("two"); init(); done("one finished");
  await Bun.sleep(100); finished("two"); tasks(); init(); done("both finished");`);
  expect((await new Claude(f.store, f.bin).run(f.turn)).outcome).toBe("end");
  expect(f.text).toEqual(["waiting for both", "one finished", "both finished"]);
});

test("an error Claude Code recovers from does not fail the turn, and a last one does", async () => {
  const problem = `send({ type: "assistant", error: "invalid_request", message: { content: [{ type: "text", text: "API Error: an image was removed." }] } });`;
  const recovered = claudeTurns(`${problem} tool("one"); toolDone("one"); done("finished anyway");`);
  expect((await new Claude(recovered.store, recovered.bin).run(recovered.turn)).outcome).toBe("end");
  expect(recovered.text).toEqual(["finished anyway"]);
  // A subagent that carries on says nothing about the worker's own error.
  const last = claudeTurns(`tool("one"); toolDone("one"); ${problem}
  send({ type: "assistant", parent_tool_use_id: "sub", message: { content: [{ type: "text", text: "still here" }] } }); done("");`);
  await expect(new Claude(last.store, last.bin).run(last.turn)).rejects.toThrow("failed turn");
});

test("a Claude turn that only waits for its background work shows an open background call", async () => {
  const f = claudeTurns(`
  tool("cmd"); toolDone("cmd"); tasks("one"); done("waiting");
  await Bun.sleep(50); finished("one"); tasks(); init(); done("finished");`);
  const trace: string[] = [];
  f.turn.nativeTools = { async confirm() { return false; }, trace(_id, tool, phase) { trace.push(tool + " " + phase); } };
  await new Claude(f.store, f.bin).run(f.turn);
  expect(trace).toEqual(["claude.Bash started", "claude.Bash completed", "claude.background started", "claude.background completed"]);
});

test("LM hears which calls Claude Code's own check stopped and which ran, and takes no other denial for that", async () => {
  const f = claudeTurns(`
  const call = (id, name, input) => send({ type: "assistant", message: { content: [{ type: "tool_use", id, name, input }] } });
  const denied = (id, more) => { send({ type: "system", subtype: "permission_denied", tool_name: "Bash", tool_use_id: id, ...more });
    send({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: "denied", is_error: true }] } }); };
  const bash = (id, command) => call(id, "Bash", { command, description: "Words " + id });
  bash("a", "./release.sh"); denied("a", { decision_reason_type: "classifier", decision_reason: "[Destructive or Unwanted Actions]" });
  bash("b", "./release.sh"); toolDone("b");
  bash("c", "./outage.sh"); denied("c", { decision_reason_type: "classifier", decision_reason: "Classifier unavailable" });
  bash("d", "./no-check.sh"); denied("d", { decision_reason_type: "classifier", decision_reason_code: "auto_mode_stop_no_verdict" });
  bash("e", "./rule.sh"); denied("e", { decision_reason_type: "rule", decision_reason: "deny rule" });
  call("f", "Write", { file_path: "/etc/x", content: "one" }); denied("f", { decision_reason_type: "classifier", decision_reason: "[Unauthorized Access]" });
  denied("unknown", { decision_reason_type: "classifier", decision_reason: "[Unauthorized Access]" });
  done("ok");`);
  const seen: unknown[] = [];
  f.turn.nativeTools = { async confirm() { throw new Error("nobody asks LM"); }, trace() {}, checked(tool, exact, result, action) { seen.push([tool, exact.input, exact.cwd === f.turn.cwd, result, action()]); } };
  await new Claude(f.store, f.bin).run(f.turn);
  const release = { command: "./release.sh" }, file = { file_path: "/etc/x", content: "one" };
  expect(seen).toEqual([["claude.Bash", release, true, "stopped", "$ ./release.sh"], ["claude.Bash", release, true, "ran", "$ ./release.sh"],
    ["claude.Write", file, true, "stopped", expect.stringContaining("Write /etc/x")]]);
});

test("both engines report a shell command by its short name, never by its arguments", async () => {
  const claude = claudeTurns(`
  send({ type: "assistant", message: { content: [{ type: "tool_use", id: "one", name: "Bash", input: { command: "cd /srv && KEY=sk-secret bun test packages/core", description: "Test" } }] } });
  toolDone("one"); send({ type: "assistant", message: { content: [{ type: "tool_use", id: "two", name: "Read", input: { file_path: "/srv/a.ts" } }] } }); toolDone("two"); done("ok");`);
  const seen: (string | undefined)[][] = [];
  claude.turn.nativeTools = { async confirm() { return false; }, trace(_id, tool, phase, step, command) { seen.push([tool, phase, step, command]); } };
  await new Claude(claude.store, claude.bin).run(claude.turn);
  expect(seen).toEqual([["claude.Bash", "started", "Test", "bun test"], ["claude.Bash", "completed", undefined, undefined],
    ["claude.Read", "started", "Read a.ts", undefined], ["claude.Read", "completed", undefined, undefined]]);
  const codex = fixture(quietCommand.replaceAll('id:"cmd"', 'id:"cmd",command:"/bin/zsh -lc \'KEY=sk-secret bun test packages/core\'"'));
  seen.length = 0;
  codex.turn.nativeTools = claude.turn.nativeTools;
  await new Codex(codex.store, codex.bin).run(codex.turn);
  expect(seen).toEqual([["codex.commandExecution", "started", undefined, "bun test"], ["codex.commandExecution", "completed", undefined, undefined]]);
});

test("a Claude call is described by its file name or its own short description, never by a command, path or content", () => {
  expect(nativeStep("Bash", { command: "curl -H 'token: abc'", description: "Check the\n  health page" })).toBe("Check the health page");
  expect(nativeStep("Bash", { command: "ls" })).toBe("");
  expect(nativeStep("Edit", { file_path: "/Users/someone/work/app/page.tsx", old_string: "a", new_string: "b" })).toBe("Edit page.tsx");
  expect(nativeStep("Read", {})).toBe("");
  // Another server's tool may use the same field for content.
  expect(nativeStep("mcp__tickets__create", { description: "Customer data" })).toBe("");
  expect(nativeStep("Agent", { description: "x".repeat(500), prompt: "p" })).toHaveLength(120);
});

test("background work that ends during a Claude turn keeps the follow-up turn, and ends cleanly without one", async () => {
  const followed = claudeTurns(`tasks("one"); finished("one"); tasks(); done("first"); await Bun.sleep(100); init(); done("second");`);
  const alone = claudeTurns(`tasks("one"); finished("one"); tasks(); done("only");`);
  const [a, b] = await Promise.all([followed, alone].map(f => new Claude(f.store, f.bin).run(f.turn)));
  expect([a!.outcome, b!.outcome]).toEqual(["end", "end"]);
  expect(followed.text).toEqual(["first", "second"]);
  expect(alone.text).toEqual(["only"]);
});

test("the notice about background work that a restart cut off does not end the turn before the message is answered", async () => {
  // Recorded from Claude Code 2.1.357: a session resumed after its process was killed with a background command running.
  const f = claudeTurns(`
  const { uuid } = JSON.parse(line);
  const life = (state) => send({ type: "command_lifecycle", command_uuid: uuid, state });
  send({ type: "system", subtype: "task_notification", task_id: "one", status: "stopped" });
  life("queued"); init();
  send({ type: "result", subtype: "success", is_error: false, num_turns: 0, result: "", session_id: "s", origin: { kind: "task-notification" }, usage: { output_tokens: 0 } });
  life("started"); init();
  await Bun.sleep(100);
  send({ type: "assistant", message: { content: [{ type: "text", text: "PONG" }], usage: { input_tokens: 10, output_tokens: 5 } } });
  send({ type: "result", subtype: "success", is_error: false, num_turns: 1, result: "PONG", session_id: "s", origin: { kind: "unclassified" }, user_message_uuids: [uuid] });`);
  f.turn.resume = "s";
  let output = 0;
  f.turn.usage = m => { output = m.outputTokens; };
  expect(await new Claude(f.store, f.bin).run(f.turn)).toEqual({ outcome: "end", session: "s" });
  expect(f.text).toEqual(["PONG"]);
  expect(output).toBe(5);
});

test("a turn Claude Code takes for finished background work, after the answer, still ends the turn at once", async () => {
  const f = claudeTurns(`
  send({ type: "command_lifecycle", command_uuid: JSON.parse(line).uuid, state: "started" }); init();
  tasks("one"); done("waiting"); await Bun.sleep(50); finished("one"); tasks(); init();
  send({ type: "result", subtype: "success", session_id: "s", result: "finished", origin: { kind: "task-notification" } });
  await Bun.sleep(60_000);`);
  const started = Date.now();
  expect((await new Claude(f.store, f.bin).run(f.turn)).outcome).toBe("end");
  expect(Date.now() - started).toBeLessThan(4_000);
  expect(f.text).toEqual(["waiting", "finished"]);
});

test("a background task that is stopped ends the turn, even with other events after the answer", async () => {
  const f = claudeTurns(`tasks("one"); done("only"); await Bun.sleep(50); tasks(); send({ type: "system", subtype: "task_updated" }); await Bun.sleep(60_000);`);
  f.turn.signal = AbortSignal.timeout(15_000);
  const started = Date.now();
  expect((await new Claude(f.store, f.bin).run(f.turn)).outcome).toBe("end");
  expect(Date.now() - started).toBeLessThan(10_000);
  expect(f.text).toEqual(["only"]);
}, 20_000);

/** A fake Claude Code that echoes a message when it reads it, like the real one. The program runs once per stdin line. */
const claudeSteering = (program: string) => {
  const f = fixture(`
if (process.argv.includes("--version")) { console.log("2.1.346 (Claude Code)"); process.exit(0); }
if (!process.argv.includes("--replay-user-messages")) process.exit(4);
const done = (result) => send({ type: "result", subtype: "success", session_id: "s", result });
const init = () => send({ type: "system", subtype: "init", session_id: "s" });
const tool = (id) => send({ type: "assistant", message: { content: [{ type: "tool_use", id, name: "Bash", input: {} }] } });
const toolDone = (id) => send({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] } });
const read = (m) => send({ ...m, isReplay: true });
const said = (m) => m.message.content + (m.isSynthetic ? " (from the Queue)" : "");
let n = 0;
for await (const line of console) {
  const m = JSON.parse(line);
  ${program}
}`);
  f.turn.account = { name: "demo", provider: "claude", tags: [] };
  f.store.token = async () => "fake-oauth";
  const pending: { text: string; wake?: true }[] = [], consumed: string[] = [];
  let notify: (() => void) | undefined, detached = 0;
  f.turn.onSteering = fn => { notify = fn; return () => { notify = undefined; detached++; }; };
  f.turn.previewSteering = () => {
    const batch = pending[0];
    return batch && { ...batch, accept: () => { expect(pending.shift()).toBe(batch); consumed.push(batch.text); } };
  };
  const message = (text: string, wake?: true) => { pending.push({ text, ...(wake ? { wake } : {}) }); notify?.(); };
  return { ...f, pending, consumed, message, detached: () => detached, listening: () => !!notify };
};

test("a message reaches Claude Code during a running command, once, and later ones follow in order", async () => {
  // The command only ends after the first message has arrived.
  const f = claudeSteering(`
  n++;
  if (n === 1) { init(); tool("cmd"); }
  if (n === 2) { toolDone("cmd"); read(m); tool("next"); }
  if (n === 3) { toolDone("next"); read(m); done("saw " + said(m)); }`);
  let sent = false;
  f.turn.nativeTools = { async confirm() { return false; }, trace(id, _, phase) {
    if (id !== "cmd" || phase !== "started" || sent) return;
    sent = true;
    f.message("first");
    f.message("second", true);
    expect(f.consumed).toEqual([]);
  } };
  expect((await new Claude(f.store, f.bin).run(f.turn)).outcome).toBe("end");
  expect(f.consumed).toEqual(["first", "second"]);
  expect(f.text).toEqual(["saw second (from the Queue)"]);
  expect([f.detached(), f.listening()]).toEqual([1, false]);
});

test("a message that arrives as Claude Code finishes gets one more turn", async () => {
  const f = claudeSteering(`
  n++;
  if (n === 1) { init(); tool("cmd"); }
  if (n === 2) { toolDone("cmd"); done("first answer"); await Bun.sleep(100); init(); read(m); done("saw " + said(m)); }`);
  f.turn.nativeTools = { async confirm() { return false; }, trace(_, __, phase) { if (phase === "started") f.message("late"); } };
  expect((await new Claude(f.store, f.bin).run(f.turn)).outcome).toBe("end");
  expect(f.text).toEqual(["first answer", "saw late"]);
  expect(f.consumed).toEqual(["late"]);
});

// The order Claude Code 2.1.346 really uses. A message from the host that gets its own turn has no echo,
// and every message is reported as completed after the result.
test("a wake that arrives as Claude Code finishes is consumed, and the turn ends without waiting", async () => {
  const f = claudeSteering(`
  const life = (state) => send({ type: "command_lifecycle", command_uuid: m.uuid, state, uuid: "event", session_id: "s" });
  n++;
  if (n === 1) { init(); tool("cmd"); }
  if (n > 1) life("queued");
  if (n === 2) { toolDone("cmd"); done("first answer"); }
  if (n > 1) { life("started"); init(); done("saw " + said(m)); life("completed"); }`);
  f.turn.nativeTools = { async confirm() { return false; }, trace(_, __, phase) {
    if (phase !== "started") return;
    f.message("one", true);
    f.message("two", true);
  } };
  const started = Date.now();
  expect((await new Claude(f.store, f.bin).run(f.turn)).outcome).toBe("end");
  expect(Date.now() - started).toBeLessThan(10_000);
  expect(f.text).toEqual(["first answer", "saw one (from the Queue)", "saw two (from the Queue)"]);
  expect(f.consumed).toEqual(["one", "two"]);
  expect(f.pending).toEqual([]);
});

test("a message Claude Code never reads stays queued", async () => {
  const f = claudeSteering(`
  n++;
  if (n === 1) { init(); tool("cmd"); }
  if (n === 2) { read({ ...m, uuid: "another-message" }); toolDone("cmd");
    send({ type: "result", subtype: "error", is_error: true, session_id: "s", result: "prompt is too long" }); }`);
  f.turn.nativeTools = { async confirm() { return false; }, trace(_, __, phase) { if (phase === "started") f.message("unread"); } };
  expect((await new Claude(f.store, f.bin).run(f.turn)).outcome).toBe("context");
  expect(f.consumed).toEqual([]);
  expect(f.pending.map(p => p.text)).toEqual(["unread"]);
});

test("force-stopping a Claude Code that ignores TERM also stops its commands", async () => {
  const mark = "64." + String(process.pid).padStart(6, "0");
  const f = claudeTurns(`
  process.on("SIGTERM", () => {});
  Bun.spawn(["sleep", "${mark}"], { detached: true, stdio: ["ignore", "ignore", "ignore"] });
  tool("cmd"); await Bun.sleep(60_000);`);
  const running = () => Bun.spawnSync(["pgrep", "-f", "sleep " + mark]).stdout.toString().trim() !== "";
  const cancel = new AbortController();
  f.turn.signal = cancel.signal;
  let before = false;
  f.turn.nativeTools = { async confirm() { return false; }, trace() { before = running(); cancel.abort(); } };
  await new Claude(f.store, f.bin).run(f.turn).catch(() => {});
  expect(before).toBe(true);
  await Bun.sleep(100);
  expect(running()).toBe(false);
}, 10_000);

test("a quiet Claude command or background task can outlive the CLI idle timer", async () => {
  const f = claudeTurns(`
  tool("cmd"); await Bun.sleep(150); toolDone("cmd");
  tasks("one"); done("waiting"); await Bun.sleep(150); finished("one"); tasks(); init(); done("finished");`);
  const schedule = globalThis.setTimeout;
  let ticks = 0, active = false;
  const timer = spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms: number, ...args: unknown[]) =>
    active && ms === QUIET.everyMs ? schedule(() => { ticks++; fn(); }, 15) : schedule(fn, ms, ...args)) as typeof setTimeout);
  try {
    f.turn.nativeTools = { async confirm() { return false; }, trace(_, __, phase) { if (phase === "started") active = true; } };
    expect((await new Claude(f.store, f.bin).run(f.turn)).outcome).toBe("end");
    expect(ticks).toBeGreaterThan(5);
    expect(f.text).toEqual(["waiting", "finished"]);
  } finally {
    timer.mockRestore();
  }
});

/** The idle limit in a time that a test can wait for. */
async function quietAfter<T>(everyMs: number, times: number, run: () => Promise<T>) {
  const usual = { ...QUIET };
  Object.assign(QUIET, { everyMs, times });
  try { return await run(); } finally { Object.assign(QUIET, usual); }
}
const failure = (run: Promise<unknown>) => run.then(() => { throw new Error("The turn did not fail."); }, (e) => e as EngineCut);

test("a turn that Claude Code leaves unfinished says how it ended: exit code, signal or stopped by LM", async () => {
  const run = (events: string) => { const f = claudeTurns(events); return failure(new Claude(f.store, f.bin).run(f.turn)); };
  const exited = await run(`console.error("(node:1) note: all is well\\nError: spawn EAGAIN"); process.exit(7);`);
  expect(exited).toBeInstanceOf(EngineCut);
  expect(exited.how).toEqual({ by: "other", exitCode: 7, signal: null, errors: "Error: spawn EAGAIN" });
  expect(exited.message).toBe("Claude Code disconnected without a completed turn: it ended by itself (exit code 7). Its last error output: Error: spawn EAGAIN");
  const killed = await run(`process.kill(process.pid, "SIGKILL"); await Bun.sleep(5_000);`);
  expect(killed.how).toEqual({ by: "other", exitCode: null, signal: "SIGKILL" });
  expect(killed.message).toBe("Claude Code disconnected without a completed turn: something other than LM ended it (signal SIGKILL).");
  const hung = await quietAfter(50, 6, () => run(`await Bun.sleep(5_000);`));
  expect(hung.how).toEqual({ by: "lm", exitCode: null, signal: "SIGTERM" });
  expect(hung.message).toMatch(/^Claude Code disconnected without a completed turn: LM stopped it after .+ without output \(signal SIGTERM\)\.$/);
});

test("answers over the maximum length cut the turn off, so its job can go on. Any other failed turn is only an error", async () => {
  const run = (said: string) => { const f = claudeTurns(`send({ type: "result", subtype: "success", is_error: true, session_id: "s", result: ${JSON.stringify(said)} });`);
    return failure(new Claude(f.store, f.bin).run(f.turn)); };
  const long = await run("API Error: Claude's response exceeded the 128000 output token maximum. To configure this behavior, set the CLAUDE_CODE_MAX_OUTPUT_TOKENS environment variable.");
  expect(long).toBeInstanceOf(EngineCut);
  expect(long.how).toEqual({ by: "other", exitCode: null, signal: null, reason: "length" });
  const other = await run("API Error: 500 Internal server error");
  expect(other).not.toBeInstanceOf(EngineCut);
  expect(other.message).toBe("Claude Code reported a failed turn. Check the session before retrying.");
});

test("an account without the chosen model says which model it is, and LM doesn't run another one", async () => {
  // As Claude Code 2.1.358 answers for a model that the account can't use.
  const said = "There's an issue with the selected model (claude-opus-5-6). It may not exist or you may not have access to it. Run --model to pick a different model.";
  const f = claudeTurns(`send({ type: "assistant", error: "model_not_found", message: { model: "<synthetic>", content: [{ type: "text", text: ${JSON.stringify(said)} }] } });
  send({ type: "result", subtype: "success", is_error: true, api_error_status: 404, session_id: "s", result: ${JSON.stringify(said)} });`);
  const refused = await failure(new Claude(f.store, f.bin, "claude-opus-5-6").run(f.turn));
  expect(refused.message).toBe("This Claude account can't use claude-opus-5-6, or that model doesn't exist. Choose another model.");
});

test("error output keeps credentials, addresses, protocol lines and the chat out of the turn's error", async () => {
  const f = claudeTurns(`
  console.error("x".repeat(9_000) + " error");
  console.error("Error: my secret plan for the garden is not found");
  console.error('{"type":"error","text":"protocol"}');
  console.error("fatal: fake-oauth was refused for ann@example.com");
  console.error("Error: token=abcdefghijkl sk-ant-oat01-abcdefgh failed");
  process.exit(1);`);
  f.turn.prompt = "Here is my secret plan for the garden";
  const { how } = await failure(new Claude(f.store, f.bin).run(f.turn));
  expect(how.errors).toBe("fatal: [redacted] was refused for [address] | Error: token=[hidden] [redacted] failed");
  // A line without its start may have lost what marks a credential, and one long line is only that.
  const long = claudeTurns(`console.error("sk-ant-" + "a".repeat(9_000) + " error"); process.exit(1);`);
  expect((await failure(new Claude(long.store, long.bin).run(long.turn))).how.errors).toBeUndefined();
  expect(lastErrors("ok\n".repeat(3) + "error 1\nerror 2\nerror 3\nerror 4", "test")).toBe("error 2 | error 3 | error 4");
});

test("time that the Mac was asleep is no silence: a Claude that connects again after it is not stopped", async () => {
  // Every timer of this process is overdue after the pause, as after a sleep. The limit is 1 second.
  const f = claudeTurns(`await Bun.sleep(1_900); done("connected again");`);
  let slept = false;
  f.turn.nativeSession = () => { if (!slept) { slept = true; setTimeout(() => Bun.sleepSync(1_600), 10); } };
  const { outcome } = await quietAfter(100, 10, () => new Claude(f.store, f.bin).run(f.turn));
  expect([outcome, slept, f.text]).toEqual(["end", true, ["connected again"]]);
});

test("a Claude subagent's messages stay out of the worker's reply and context meter", async () => {
  const f = claudeTurns(`
  send({ type: "assistant", message: { content: [{ type: "text", text: "mine" }], usage: { input_tokens: 10, output_tokens: 1 } } });
  send({ type: "assistant", parent_tool_use_id: "sub", message: { content: [{ type: "text", text: "helper" }], usage: { input_tokens: 500, output_tokens: 1 } } });
  done("mine");`);
  const context: number[] = [];
  f.turn.usage = u => { context.push(u.context!); };
  expect((await new Claude(f.store, f.bin).run(f.turn)).outcome).toBe("end");
  expect(f.text).toEqual(["mine"]);
  expect(context.at(-1)).toBe(11);
});

test("the context meter uses the window of the model that answers, also while it works", async () => {
  const f = claudeTurns(`
  send({ type: "assistant", message: { model: "claude-opus-5-5", content: [], usage: { input_tokens: 150_000, output_tokens: 1 } } });
  send({ type: "assistant", parent_tool_use_id: "sub", message: { model: "claude-haiku-5-5", content: [], usage: { input_tokens: 5, output_tokens: 1 } } });
  send({ type: "result", subtype: "success", session_id: "s", result: "ok",
    modelUsage: { "claude-haiku-5-5": { contextWindow: 200_000 }, "claude-opus-5-5": { contextWindow: 900_000 } } });`);
  const windows: number[] = [];
  f.turn.usage = u => { windows.push(u.window!); };
  expect((await new Claude(f.store, f.bin).run(f.turn)).outcome).toBe("end");
  expect(windows).toEqual([1_000_000, 1_000_000, 900_000]);
});

test("native benchmark stops before model input when Codex reports a networked workspace", async () => {
  const f = benchmarkCodex(true);
  await expect(f.codex.run(f.turn)).rejects.toThrow("offline benchmark workspace");
  expect(f.tools).toEqual([]);
  expect(f.traces).toEqual([]);
});

for (const allow of [false, true]) {
  test("native Codex keeps profile defaults and forwards a provider decision once, allow=" + allow, async () => {
    const program = codexProgram.replace('m.params.sandbox!=="read-only"',
      '"sandbox" in m.params || "approvalPolicy" in m.params || "environments" in m.params')
      .replace('send({method:"item/tool/call",id:201', 'send({method:"item/commandExecution/requestApproval",id:200,params:{threadId:"thread",turnId:"turn",itemId:"shell",command:"git status"}}); send({method:"item/tool/call",id:201')
      .replace('if(m.id===201 && m.result)', `
        if(m.id===200 && m.result?.decision==="${allow ? "accept" : "decline"}") globalThis.checked=true;
        if(m.id===201 && m.result && globalThis.checked)`);
    const f = fixture(program);
    const seen: string[] = [];
    f.turn.nativeTools = {
      confirm: async (tool, input, call) => {
        seen.push(tool); expect(JSON.stringify(input)).toContain("git status");
        // The request names no folder. LM does not fill in its own, and nothing recognizes the command again.
        expect(JSON.stringify(input)).toContain("not known"); expect(call).toBeDefined(); expect(call!.exact).toBeUndefined();
        return allow;
      },
      trace() {},
    };
    expect((await new Codex(f.store, f.bin).run(f.turn)).outcome).toBe("end");
    expect(seen).toEqual(["codex.commandExecution"]);
    expect(f.tools).toEqual(["read"]);
  });

  test("native Claude Auto uses built-ins and forwards only outstanding permission requests, allow=" + allow, async () => {
    const f = fixture(`
      if (["--tools","--setting-sources","--strict-mcp-config","--dangerously-skip-permissions"].some(x=>process.argv.includes(x)) ||
          process.argv[process.argv.indexOf("--permission-mode")+1]!=="auto" ||
          !process.argv.includes("--permission-prompt-tool=stdio")) process.exit(1);
      for await (const line of console) {
        const m=JSON.parse(line);
        if(m.type==="user") {
          send({type:"system",subtype:"init",session_id:"native"});
          send({type:"control_request",request_id:"a",request:{subtype:"can_use_tool",tool_name:"Bash",input:{command:"git status",token:"never-store"}}});
        } else if(m.type==="control_response") {
          const answer=m.response.response;
          if(m.response.request_id!=="a" || answer.behavior!=="${allow ? "allow" : "deny"}")process.exit(2);
          if(${allow} && answer.updatedInput.command!=="git status")process.exit(3);
          send({type:"result",subtype:"success",session_id:"native",result:"finished"});
          break;
        }
      }`);
    f.store.token = async () => "fake";
    const seen: string[] = [];
    f.turn.nativeTools = {
      confirm: async (tool, input) => {
        seen.push(tool);
        expect(JSON.stringify(input)).not.toContain("never-store");
        expect(JSON.stringify(input)).toContain("git status");
        return allow;
      }, trace() {},
    };
    expect((await new Claude(f.store, f.bin).run(f.turn)).outcome).toBe("end");
    expect(seen).toEqual(["claude.Bash"]);
    expect(f.tools).toEqual([]);
  });
}

test("native Claude permission requests reach the owner as the full command and cwd, or the file and change, redacted", async () => {
  // #158: the card showed only 'fields: preview'. The fake CLI asks for a Bash call carrying two
  // credentials and the account's own token, then a Write, and checks it gets the original input back.
  const command = "cd relay && GITHUB_TOKEN=ghp_" + "a".repeat(36) + " node release.mjs \\\n  --header 'Authorization: Bearer abcdefghijklmnop' --token=oat-account-secret-0001";
  const f = fixture(`
    const asks = [
      {tool_name:"Bash",input:{command:${JSON.stringify(command)},description:"Release the relay",timeout:120000}},
      {tool_name:"Write",input:{file_path:"/srv/app/config.ts",content:"export const a = 1;\\nexport const b = 2;\\n"}},
    ];
    let i = 0;
    for await (const line of console) {
      const m=JSON.parse(line);
      if(m.type==="user") {
        send({type:"system",subtype:"init",session_id:"native"});
        folder("t0"); folder("t1");
        send({type:"control_request",request_id:"r0",request:{subtype:"can_use_tool",tool_use_id:"t0",...asks[0]}});
      } else if(m.type==="control_response") {
        if(m.response.request_id!=="r"+i || m.response.response.behavior!=="allow")process.exit(2);
        if(JSON.stringify(m.response.response.updatedInput)!==JSON.stringify(asks[i].input))process.exit(3);
        if(++i<asks.length) send({type:"control_request",request_id:"r"+i,request:{subtype:"can_use_tool",tool_use_id:"t"+i,...asks[i]}});
        else {send({type:"result",subtype:"success",session_id:"native",result:"finished"});break;}
      }
    }`);
  f.store.token = async () => "oat-account-secret-0001";
  const asked: [string, unknown][] = [];
  f.turn.nativeTools = { confirm: async (tool, input) => { asked.push([tool, input]); return true; }, trace() {} };
  expect((await new Claude(f.store, f.bin).run(f.turn)).outcome).toBe("end");
  expect(asked.map(([tool]) => tool)).toEqual(["claude.Bash", "claude.Write"]);
  const [bash, write] = asked.map(([, input]) => input as Record<string, string>);
  const shown = "cd relay && GITHUB_TOKEN=[hidden] node release.mjs \\\n  --header 'Authorization: [hidden] [hidden]' --token=[hidden]";
  const at = realpathSync(f.turn.cwd);
  expect(bash).toEqual({ command: shown, cwd: at, description: "Release the relay", preview: "cwd: " + at + "\n$ " + shown });
  expect(write).toEqual({ path: "/srv/app/config.ts", change: "Create or replace with 2 lines (40 bytes)",
    preview: "Write /srv/app/config.ts\nCreate or replace with 2 lines (40 bytes):\nexport const a = 1;\nexport const b = 2;" });
  for (const secret of ["ghp_", "abcdefghijklmnop", "oat-account-secret"]) expect(JSON.stringify(asked)).not.toContain(secret);
});

test("Claude Code names the folder of each call: LM's own idea of it never reaches the owner, and without a name no answer counts later", async () => {
  // The shell moved with pushd, which LM can't follow. The second call is not named, as with hooks that a company switched off.
  const f = claudeTurns(`
  const ask = (id, name, input) => { send({ type: "assistant", message: { content: [{ type: "tool_use", id, name, input }] } });
    send({ type: "control_request", request_id: id, request: { subtype: "can_use_tool", tool_use_id: id, tool_name: name, input } }); };
  folder("a", "/work/tree/sub"); ask("a", "Bash", { command: "./release.sh" });
  ask("b", "Bash", { command: "./release.sh" });
  ask("c", "ExitWorktree", { action: "remove" });
  folder("d", "/helper", { agent_id: "h" }); ask("d", "Bash", { command: "ls" });
  await Bun.sleep(100); done("ok"); process.exit(0);`);
  const asked: unknown[] = [];
  f.turn.nativeTools = { async confirm(tool, input, call) { asked.push([tool, (input as { cwd?: string }).cwd, call?.exact?.cwd]); return false; }, trace() {} };
  expect((await new Claude(f.store, f.bin).run(f.turn)).outcome).toBe("end");
  expect(asked).toEqual([["claude.Bash", "/work/tree/sub", "/work/tree/sub"], ["claude.Bash", "not known", undefined], ["claude.ExitWorktree", undefined, undefined], ["claude.Bash", "/helper", "/helper"]]);
});

test("while one call waits for the owner, Claude Code's other calls go on, and everything it said meanwhile comes in order", async () => {
  const f = fixture(`
  const say = (text) => send({ type: "assistant", message: { content: [{ type: "text", text }] } });
  const ask = (id) => { folder(id); send({ type: "control_request", request_id: id, request: { subtype: "can_use_tool", tool_use_id: id, tool_name: "Bash", input: { command: id } } }); };
  const told = async (id) => { while (!globalThis.heard?.includes(id)) await Bun.sleep(5); };
  let answers = 0;
  for await (const line of console) {
    const m = JSON.parse(line);
    if (m.type === "control_response" && ++answers === 2) { send({ type: "result", subtype: "success", session_id: "s", result: "end" }); process.exit(0); }
    if (m.type !== "user") continue;
    send({ type: "system", subtype: "init", session_id: "s" });
    ask("one");
    void (async () => { folder("b"); say("first"); await told("b"); say("second"); ask("two"); await told("two"); say("third"); await Bun.write("went-on", "."); })();
  }`);
  f.store.token = async () => "fake";
  const log: string[] = [];
  f.turn.text = (s) => { log.push(s); };
  f.turn.nativeTools = { async confirm(_, input) {
    const { command } = input as { command: string };
    log.push("asks " + command);
    if (command === "one") for (let i = 0; !existsSync(join(f.turn.cwd, "went-on")); i++) { if (i > 300) throw new Error("The other calls stood still."); await Bun.sleep(5); }
    log.push("answered " + command);
    return true;
  }, trace() {} };
  expect((await new Claude(f.store, f.bin).run(f.turn)).outcome).toBe("end");
  expect(log).toEqual(["asks one", "answered one", "first", "second", "asks two", "answered two", "third", "end"]);
});

test("a Claude Code that ends while a call waits for the owner fails the turn once the answer is there", async () => {
  const f = claudeTurns(`folder("a"); send({ type: "control_request", request_id: "a", request: { subtype: "can_use_tool", tool_use_id: "a", tool_name: "Bash", input: { command: "one" } } }); await Bun.sleep(50); process.exit(7);`);
  let answered = false;
  f.turn.nativeTools = { async confirm() { await Bun.sleep(300); answered = true; return false; }, trace() {} };
  const error = await failure(new Claude(f.store, f.bin).run(f.turn));
  expect([answered, error.how.exitCode]).toEqual([true, 7]);
});

test("a native call whose owner has not answered yet says so to the model, and the host gets the exact action (task 618)", async () => {
  const note = "waiting for the owner's approval: it has not run.";
  const claude = fixture(`
    for await (const line of console) {
      const m=JSON.parse(line);
      if(m.type==="user") {
        send({type:"system",subtype:"init",session_id:"native",cwd:"/work/tree"});
        folder("t","/work/tree/sub");
        send({type:"control_request",request_id:"a",request:{subtype:"can_use_tool",tool_use_id:"t",tool_name:"Bash",input:{command:"git push",description:"Push it"}}});
      } else if(m.type==="control_response") {
        if(JSON.stringify(m.response.response)!==${JSON.stringify(JSON.stringify({ behavior: "deny", message: note }))})process.exit(2);
        send({type:"result",subtype:"success",session_id:"native",result:"finished"});
        break;
      }
    }`);
  claude.store.token = async () => "fake";
  const exact: unknown[] = [];
  const confirm: NonNullable<Attempt["nativeTools"]>["confirm"] = async (_tool, input, call) => {
    exact.push(call && [call.exact, (input as { preview: string }).preview]);
    call?.waiting(note);
    return false;
  };
  claude.turn.nativeTools = { confirm, trace() {} };
  expect((await new Claude(claude.store, claude.bin).run(claude.turn)).outcome).toBe("end");
  // The model's description is left out: other words for the same command are the same action.
  expect(exact.splice(0)).toEqual([[{ input: { command: "git push" }, cwd: "/work/tree/sub" }, "cwd: /work/tree/sub\n$ git push"]]);

  // Codex can only decline, so the reason goes ahead of that as a steer. A file change counts with its content; without it, nobody could tell two apart.
  const change = [{ path: "a.ts", kind: { type: "update" }, diff: "@@\n-one\n+two" }];
  const ask = (item: string) => `send({method:"item/fileChange/requestApproval",id:${item === "known" ? 200 : 202},params:{threadId:"thread",turnId:"turn",itemId:"${item}",reason:"apply"}});`;
  const codex = fixture(codexProgram.replace('m.params.sandbox!=="read-only"', "false")
    .replace('send({method:"item/tool/call",id:201', `send({method:"item/started",params:{threadId:"thread",item:{type:"fileChange",id:"known",changes:${JSON.stringify(change)}}}}); ${ask("known")} globalThis.go=()=>send({method:"item/tool/call",id:201`)
    .replace('if(m.id===201 && m.result)', `
      if(m.method==="turn/steer" && m.params.input[0].text===${JSON.stringify(note)}) {
        if(m.params.expectedTurnId!=="turn")process.exit(9);
        globalThis.told=(globalThis.told??0)+1;
        // A refused steer must not end the turn.
        send({id:m.id,error:{message:"turn mismatch"}});
        continue;
      }
      if(m.id===200) { if(m.result?.decision!=="decline" || globalThis.told!==1)process.exit(8); ${ask("unknown")} }
      if(m.id===202) { if(m.result?.decision!=="decline" || globalThis.told!==1)process.exit(10); globalThis.go(); }
      if(m.id===201 && m.result)`));
  codex.turn.nativeTools = { confirm, trace() {} };
  expect((await new Codex(codex.store, codex.bin).run(codex.turn)).outcome).toBe("end");
  expect(exact).toEqual([[{ input: { changes: change }, cwd: codex.turn.cwd }, "Apply file changes\ncwd: " + codex.turn.cwd + "\nupdate a.ts\n  @@\n  -one\n  +two"], undefined]);
});

for (const accept of [true, false]) {
  test("Codex offers steering during a silent native wait, ack=" + accept, async () => {
    // A long-running command never emits item/completed in this fixture.
    // A second message arrives before the response to the first turn/steer.
    const f = fixture(codexProgram.split('if(m.params.input[0].text==="oversized"){')[0] + `
      send({method:"account/rateLimits/updated",params:{rateLimits:{primary:{usedPercent:22}}}});
      continue;
    }
    if(m.method==="turn/steer"){
      const value=m.params.input[0].text;
      if(m.params.threadId!=="thread" || m.params.expectedTurnId!=="turn")process.exit(6);
      if(value==="first"){
        send({method:"account/rateLimits/updated",params:{rateLimits:{primary:{usedPercent:23}}}});
        if (${accept}) {reply({turnId:"turn"});continue;}
        send({id:m.id,error:{message:"turn mismatch"}});
      }else if(value==="second" && ${accept})reply({turnId:"turn"});
      else process.exit(7);
      send({method:"turn/completed",params:{threadId:"thread",turn:{id:"turn",status:"completed"}}});
      continue;
    }
    }`);
    const pending: string[] = [];
    let notify: (() => void) | undefined;
    let detached = 0;
    f.turn.onSteering = fn => {
      notify = fn;
      return () => { notify = undefined; detached++; };
    };
    f.turn.previewSteering = () => {
      const text = pending[0];
      if (text) return { text, accept: () => { expect(pending.shift()).toBe(text); } };
    };
    f.turn.quota = q => {
      if (q.used < 22) return;
      pending.push(q.used === 22 ? "first" : "second");
      notify?.();
    };
    expect(await new Codex(f.store, f.bin).run(f.turn)).toEqual({ outcome: "end", session: "thread" });
    expect(pending).toEqual(accept ? [] : ["first", "second"]);
    expect(detached).toBe(1);
    expect(notify).toBeUndefined();
  }, 8000);
}

// #178: where the agent works, from Claude Code's own calls. It starts each run where init says, keeps a
// main-agent cd for later calls, and reports a cd or a written file's folder once the call succeeds.
test("Claude Code reports where its main agent worked: a successful cd, then a write there, never a failed call or a subagent's", async () => {
  const f = fixture(`
const use = (id, name, input, parent) => send({ type: "assistant", parent_tool_use_id: parent ?? null, message: { content: [{ type: "tool_use", id, name, input }] } });
const result = (id, is_error) => send({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: "ok", is_error }] } });
for await (const line of console) {
  send({ type: "system", subtype: "init", session_id: "s", cwd: "/repo" });
  use("t0", "Bash", { command: "cd .worktrees/missing && pwd" }); result("t0", true);
  use("t1", "Bash", { command: "git worktree add -b agent/x .worktrees/x dev && cd .worktrees/x" }); result("t1");
  use("t2", "Bash", { command: "cd apps/ui && bun test" }); result("t2");
  use("t3", "Read", { file_path: "/repo/README.md" }); result("t3");
  use("t4", "Task", { description: "look around" }); use("s1", "Bash", { command: "cd /elsewhere" }, "t4"); result("s1"); result("t4");
  use("t5", "Edit", { file_path: "/repo/.worktrees/x/src/pill.tsx" }); result("t5");
  use("t6", "mcp__loxomi__factory_task", { task: 1 }); result("t6");
  send({ type: "result", subtype: "success", session_id: "s", result: "done" });
  break;
}`);
  f.turn.account = { name: "demo", provider: "claude", tags: [] };
  f.store.token = async () => "fake-oauth";
  const worked: string[] = [];
  f.turn.nativeTools = { async confirm() { return false; }, trace() {}, workdir: (dir) => worked.push(dir) };
  expect((await new Claude(f.store, f.bin).run(f.turn)).outcome).toBe("end");
  expect(worked).toEqual(["/repo/.worktrees/x", "/repo/.worktrees/x/apps/ui", "/repo/.worktrees/x/src"]);
});

test("Codex reports a command run in its own workdir and the folder a change wrote, never the thread's own directory", () => {
  expect(codexWorkdir({ type: "commandExecution", cwd: "/repo/.worktrees/x" }, "/repo")).toBe("/repo/.worktrees/x");
  expect(codexWorkdir({ type: "commandExecution", cwd: "/repo" }, "/repo")).toBeUndefined();
  expect(codexWorkdir({ type: "commandExecution", cwd: "relative" }, "/repo")).toBeUndefined();
  expect(codexWorkdir({ type: "fileChange", changes: [{ path: "/repo/.worktrees/x/a.ts", kind: "update" }] }, "/repo")).toBe("/repo/.worktrees/x");
  expect(codexWorkdir({ type: "fileChange", changes: [{ path: "src/a.ts" }] }, "/repo")).toBe("/repo/src");
  expect(codexWorkdir({ type: "fileChange", changes: [] }, "/repo")).toBeUndefined();
  expect(codexWorkdir({ type: "mcpToolCall" }, "/repo")).toBeUndefined();
});

test("a finished Codex command in a worktree reaches the host; a failed one does not", async () => {
  const f = fixture(codexProgram.replace('m.params.sandbox!=="read-only"||', "").replace('reply({turn:{id:"turn"}});', `
  reply({turn:{id:"turn"}});
  send({method:"item/completed",params:{threadId:"thread",item:{type:"commandExecution",id:"bad",cwd:"/repo/.worktrees/gone",status:"failed"}}});
  send({method:"item/completed",params:{threadId:"thread",item:{type:"commandExecution",id:"cmd",cwd:"/repo/.worktrees/x",status:"completed"}}});
`));
  const worked: string[] = [];
  f.turn.nativeTools = { async confirm() { return false; }, trace() {}, workdir: (dir) => worked.push(dir) };
  expect((await new Codex(f.store, f.bin).run(f.turn)).outcome).toBe("end");
  expect(worked).toEqual(["/repo/.worktrees/x"]);
});

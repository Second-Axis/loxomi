// The proof run for task 618: a job that waits for the owner's approval says so. The real Claude Code and the real Codex,
// started by LM's real adapters on a throwaway Factory host, with a stub model service that asks for one step after another.
//   bun packages/cli/test/approval-wait-run.ts claude|codex|lm [case ...]
// Real time: the coordinator hears after 2 minutes, a call waits up to 4, and one answer comes after 10. About 25 minutes.
// The cases "alone" (10 minutes) and "aloneEnded" (1 minute) are for task 1257: the agent asks in a turn that has no task.
// The cases "first", "firstWaits" and "firstKilled" (half a minute each) are for task 1301: the owner's answer is the
// worker's next input.
// The case "mate" (up to 12 minutes) is for task 1366: a call to a teammate's own service, and the teammate never answers.
// MATE_WAIT=<ms> shortens it to see the rest: their no, given late, reaches the call.
// All of it runs in a sandbox without this Mac's own LM, Claude Code, Codex and Keychain, and without the network.
import { Database } from "bun:sqlite";
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { AgentLoop, ANSWER_LABEL, APPROVAL_ANSWER_LABEL, AutoEngine, CapabilityBroker, Ledger, LocalWorkspace, WorkspaceManager, type Adapter, type Engine, type Principal } from "@secondaxis/core";
import { HarnessServer } from "@secondaxis/server";
import { signalTree } from "../../core/src/agent/workspace";
import { Accounts } from "../src/accounts";
import { Claude } from "../src/claude";
import { Codex } from "../src/codex";
import { factoryCommand } from "../src/factoryInit";
import { Roles } from "../src/roles";
import { factoryRoutes, queueRole, taskQueueApi } from "../src/taskQueueApi";
import { TeamStore, teamSettingsApi } from "../src/teamCredentials";
import { SEALED } from "./sealed";

type Json = any;
type Kind = "claude" | "codex" | "lm";
const B = JSON.stringify, me = import.meta.path, [mode, ...rest] = process.argv.slice(2);
const owner: Principal = { kind: "user", id: "owner", name: "Owner" };
const WAKE = '{"queueWake":', WAITING = "waiting for the owner's approval";
const log = (...x: unknown[]) => { if (process.env.LM_SHOW) console.error("·", ...x); };
async function until<T>(what: string, check: () => T | Promise<T>, ms = 60_000): Promise<NonNullable<T>> {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(100)) { const v = await check(); if (v) return v as NonNullable<T>; }
  throw new Error("Timed out: " + what);
}

if (mode === "--host") await host();
else if (mode === "--inside") await inside(rest[0] as Kind, rest.slice(1));
else await outside(mode as Kind, rest);

async function outside(kind: Kind, cases: string[]) {
  assert.ok(["claude", "codex", "lm"].includes(kind), "Name claude, codex or lm");
  const home = realpathSync(mkdtempSync("/tmp/lmw.")), real = userInfo().homedir;
  const profile = SEALED + `(deny network-outbound (remote ip "*:*"))
(allow network-outbound (remote ip "localhost:*"))
(deny mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd.xpc"))
(deny file-write* (subpath (param "HOME")))
(deny file-read* (subpath (param "CLAUDE")) (subpath (param "CODEX")) (subpath (param "LOXOMI")) (subpath (param "KEYS")))
`;
  const run = Bun.spawn(["/usr/bin/sandbox-exec", "-D", "HOME=" + real, ...["CLAUDE=.claude", "CODEX=.codex", "LOXOMI=.loxomi", "KEYS=Library/Keychains"].flatMap(p => ["-D", p.replace("=", "=" + real + "/")]),
    "-p", profile, process.execPath, "--no-env-file", me, "--inside", kind, ...cases], {
    cwd: home, env: { HOME: home, PATH: process.env.PATH!, USER: "t", TMPDIR: home, SHELL: "/bin/zsh", LANG: "en_US.UTF-8", ...(process.env.LM_SHOW ? { LM_SHOW: "1" } : {}), ...(process.env.MATE_WAIT ? { MATE_WAIT: process.env.MATE_WAIT } : {}) },
    stdin: "ignore", stdout: "inherit", stderr: "inherit",
  });
  const timer = setTimeout(() => { console.log("FAIL the run took longer than 40 minutes"); signalTree(run.pid, "SIGKILL"); }, 40 * 60_000);
  const code = await run.exited;
  clearTimeout(timer);
  if (process.env.LM_KEEP) console.log("Kept " + home); else rmSync(home, { recursive: true, force: true });
  process.exit(code);
}

/** A Factory host as `serve --agents` builds it. The accounts, the team's keys and the model service are stubs. */
async function host() {
  const home = process.env.HOME!, cwd = join(home, "project"), root = join(home, ".loxomi"), engine = process.env.ENGINE as Engine;
  const accounts = new Accounts(root), secrets = new Map<string, string>();
  accounts.token = async () => "stub";
  const ledger = new Ledger(join(root, "ledger.db"));
  const roles = new Roles(ledger, cwd, root, undefined, process.env.HOLD ? { approvalHoldMs: Number(process.env.HOLD) } : {});
  const scope = roles.teamScope()!, member: Principal = { kind: "user", id: "teammate", name: "teammate" };
  const team = new TeamStore(scope.dir, scope.factory, owner, {
    keys: { async get(k: { name: string }) { return secrets.get(k.name) ?? null; }, async set(k: { name: string; value: string }) { secrets.set(k.name, k.value); },
      async delete(k: { name: string }) { return secrets.delete(k.name); } } as unknown as typeof Bun.secrets,
    jobs: (agent, author, text) => roles.memberJob(agent, author, text), agents: () => roles.factoryAgents(),
  });
  roles.allowMembers(a => team.isMember(a), () => team.settings().capacity === "team");
  const tasks = roles.taskHost()!, real: Record<Engine, Adapter> = { claude: new Claude(accounts, join(home, "claude"), "claude-sonnet-5-6"), codex: new Codex(accounts) } as never;
  // The stub model can't tell turns apart, so each prompt ends with a mark of its own.
  const marked = (a: Adapter): Adapter => ({ run: t => a.run(new Proxy(t, { get: (o, k) => k === "prompt" ? o.prompt + "\nTURN:" + turnOf(o) : Reflect.get(o, k, o) })) });
  const ids = new WeakMap<object, string>(), turnOf = (o: object) => { if (!ids.has(o)) ids.set(o, crypto.randomUUID().slice(0, 8)); return ids.get(o)!; };
  const server = new HarnessServer({
    ledger, owner, broker: new CapabilityBroker({ persistPath: join(root, "broker.db") }), agents: roles, ownerTurnsOnly: true, identity: team.verifier(),
    factories: factoryRoutes(teamSettingsApi(team), taskQueueApi(tasks, queueRole(tasks, team))),
    makeLoop(sessionId, l, broker, awaitApproval) {
      const role = roles.forSession(sessionId)!;
      broker.registerCapability("mcp:teammate/linear", member);
      const auto = new AutoEngine({
        owner: owner.id, cwd, scope: role.name, accepts: role.accepts, route: { preferred: engine } as never, adapters: { claude: marked(real.claude), codex: marked(real.codex) },
        pool: { accounts: async () => [{ provider: engine, name: "stub", tags: [] }], limits: () => undefined, record() {} },
      });
      return new AgentLoop({
        ledger: l, sessionId, broker, agent: { kind: "agent", id: role.name }, owner, onApprovalNeeded: awaitApproval,
        ...(role.approvals ? { approvals: role.approvals } : {}), allowNative: role.allowNative, nativeTools: () => true, policy: { publish: { "*": "ask" } },
        provider: auto as never,
        tools: [...role.tools, { spec: { name: "publish", description: "Publish a report", inputSchema: { type: "object", properties: { what: { type: "string" } } } }, grounded: false, capability: () => null,
          run: async raw => { appendFileSync(join(cwd, "published"), (raw as { what: string }).what + "\n"); return "published"; } },
          { spec: { name: "issues", description: "Search the teammate's issues", inputSchema: { type: "object", properties: { query: { type: "string" } } } }, grounded: false, capability: () => "mcp:teammate/linear",
            run: async () => { appendFileSync(join(cwd, "published"), "issues\n"); return "issues"; } }],
        roleInstructions: () => `${role.instructions()}\nMARK:${role.name}`, turnPolicy: role.turnPolicy, turnFacts: role.turnFacts, workspaces: new WorkspaceManager("lazy", async () => new LocalWorkspace(cwd)),
      });
    },
  });
  const { url } = server.start();
  ledger.subscribe(e => server.broadcast(e));
  roles.bind(server, Number(new URL(url).port), false);
  process.on("SIGTERM", () => { server.stop(); roles.stop(); team.close(); ledger.close(); process.exit(0); });
  const post = async (method: string, path: string, body: Json, token?: string) => (await (await fetch(url + path, { method, body: B(body),
    headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}) } })).json()) as Json;
  const { enrollmentToken } = await post("PUT", "/factories/" + scope.factory + "/members/" + member.id, { role: "user", reissue: true }, server.ownerToken);
  const { token: signedIn } = await post("POST", "/auth", { identityToken: enrollmentToken });
  assert.ok(signedIn, "the teammate is signed in");
  console.log(B({ url, token: server.ownerToken, member: signedIn, base: "/factories/" + scope.factory + "/tasks" }));
}

type Call = { tool: string; input: Json };
type Turn = { id: string; agent: string; reason?: string; task?: number; prompt: string; results: string[] };

/** Answers as Anthropic's and OpenAI's streaming services do. `next` says what an agent does after the results it has,
 *  and `ready` when the service sends that. */
function modelService(next: (turn: Turn) => Call | undefined, ready: (turn: Turn) => Promise<unknown> | undefined) {
  const turns = new Map<string, Turn>();
  const events = (list: { type: string }[]) => new Response(list.map(e => `event: ${e.type}\ndata: ${B(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
  const flat = (content: any): string => typeof content === "string" ? content : Array.isArray(content) ? content.map(c => c.text ?? flat(c.content ?? "")).join("\n") : "";
  const decide = async (raw: string, prompt: string, results: string[]): Promise<Call | undefined> => {
    const agent = /MARK:([\w-]+)/.exec(raw)?.[1], id = [...prompt.matchAll(/TURN:(\w+)/g)].at(-1)?.[1];
    if (!agent || !id) return undefined;
    const line = prompt.split("\n").filter(l => l.includes(WAKE)).at(-1), wake = line ? JSON.parse(line.slice(line.indexOf(WAKE))).queueWake : undefined;
    const turn: Turn = { id, agent, reason: wake?.reason, task: wake?.task, prompt, results };
    if (!turns.has(id)) log("turn", agent, wake ? B(wake) : "");
    turns.set(id, turn);
    const call = next(turn);
    await ready(turn);
    log(agent, id, results.length ? "got " + B(results.at(-1)).slice(0, 220) : "", call ? "calls " + B(call).slice(0, 160) : "ends its turn");
    return call;
  };
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path.endsWith("/usage")) return Response.json({ plan_type: "pro", rate_limit: { allowed: true, limit_reached: false, primary_window: { used_percent: 1, limit_window_seconds: 18000, reset_after_seconds: 9000, reset_at: Math.floor(Date.now() / 1000) + 9000 }, secondary_window: null } });
    log(req.method, path);
    if (req.method !== "POST" || !/\/(messages|responses)$/.test(path)) return new Response("{}", { status: 404 });
    const bytes = new Uint8Array(await req.arrayBuffer()), raw = new TextDecoder().decode(req.headers.get("content-encoding") === "zstd" ? Bun.zstdDecompressSync(bytes) : bytes);
    const body = JSON.parse(raw) as any, id = crypto.randomUUID().slice(0, 8);
    if (path.endsWith("/messages")) {
      const asked = body.messages.findLastIndex((m: any) => m.role === "user" && flat(m.content).includes("TURN:") && !m.content.some?.((c: any) => c.type === "tool_result"));
      const done: string[] = [];
      for (const m of body.messages.slice(asked + 1)) for (const c of Array.isArray(m.content) ? m.content : [{ type: "text", text: m.content }])
        if (c.type === "tool_result") done.push(flat(c.content)); else if (/user|system/.test(m.role) && [APPROVAL_ANSWER_LABEL, ANSWER_LABEL].some(l => c.text?.includes(l + "{")) && done.length) done[done.length - 1] += "\n" + c.text;
      const call = asked >= 0 && body.tools?.length ? await decide(raw, flat(body.messages[asked].content), done) : undefined;
      // The shell and the worktree tools are Claude Code's own. LM's tools come over MCP, some of them only after a search.
      const name = !call ? "" : call.tool === "shell" ? "Bash" : /^[A-Z]/.test(call.tool) ? call.tool : "mcp__loxomi__" + call.tool;
      const input = call?.tool === "shell" ? { ...call.input, description: "Run the step" } : call?.input;
      if (!body.stream) return Response.json({ id: "msg_" + id, type: "message", role: "assistant", model: body.model, content: [{ type: "text", text: "finished" }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } });
      return events([
        { type: "message_start", message: { id: "msg_" + id, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } },
        { type: "content_block_start", index: 0, content_block: call ? { type: "tool_use", id: "toolu_" + id, name, input: {} } : { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: call ? { type: "input_json_delta", partial_json: B(input) } : { type: "text_delta", text: "finished" } }, { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: call ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } }, { type: "message_stop" },
      ] as never);
    }
    const input = body.input, asked = input.findLastIndex((i: any) => i.role === "user" && flat(i.content).includes("TURN:"));
    // What came of each call, with any message that joined the turn after it.
    const done: string[] = [];
    for (const i of input.slice(asked + 1)) if (/_call_output$/.test(i.type)) done.push(flat(i.output)); else if (i.role === "user" && done.length) done[done.length - 1] += "\n" + flat(i.content);
    const call = asked >= 0 ? await decide(raw, flat(input[asked].content), done) : undefined;
    // This model calls everything from a script, through Codex's own exec tool.
    const script = !call ? "" : `// @exec: {"yield_time_ms": 900000}\n` + (call.tool === "shell"
      ? `text(await tools.exec_command(${B({ cmd: call.input.command, ...(call.input.workdir ? { workdir: call.input.workdir } : {}), yield_time_ms: 25_000 })}));`
      : `text(await tools[ALL_TOOLS.find(t => t.name.endsWith(${B(call.tool)})).name](${B(call.input)}));`);
    const item = call ? { type: "custom_tool_call", id: "ctc_" + id, call_id: "call_" + id, name: "exec", namespace: "functions", input: script }
      : { type: "message", id: "msg_" + id, role: "assistant", content: [{ type: "output_text", text: "finished" }] };
    return events([
      { type: "response.created", response: { id: "resp_" + id } }, { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { id: "resp_" + id, usage: { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 } } },
    ] as never);
  } });
  return { url: "http://127.0.0.1:" + server.port, turns: () => [...turns.values()] };
}

async function inside(kind: Kind, only: string[]) {
  const home = process.env.HOME!, project = join(home, "project"), root = join(home, ".loxomi"), started = performance.now(), engine: Engine = kind === "codex" ? "codex" : "claude";
  const since = (t: number) => ((performance.now() - t) / 1000).toFixed(0) + " s";
  const pass = (text: string) => console.log(`PASS ${kind}: ${text}  (${since(started)})`);
  const sh = (...argv: string[]) => { const r = Bun.spawnSync(argv, { cwd: project, stderr: "pipe" }); assert.equal(r.exitCode, 0, r.stderr.toString()); };
  // What the owner's project looks like: a repository with two worktrees under .worktrees and one outside.
  for (const dir of [project, join(home, ".claude"), join(root, "homes/stub")]) mkdirSync(dir, { recursive: true });
  for (const a of [["init", "-q", "-b", "main"], ["config", "user.name", "T"], ["config", "user.email", "t@example.test"], ["commit", "-q", "--allow-empty", "-m", "base"],
    ["worktree", "add", "-q", "-b", "agent/a", ".worktrees/a"], ["worktree", "add", "-q", "-b", "agent/out", "../outside"]]) sh("git", ...a);
  await factoryCommand(["init", "--defaults", "--template", new URL("../../core/test/fixtures/lead-team", import.meta.url).pathname], undefined, () => {}, { root, cwd: project });

  // What each agent does. The worker makes its step and reports what came of it. The coordinator tries to answer.
  let what = "", plan: Call[] | undefined, alone = false;
  const command = () => `echo ${what} >> published`;
  const step = (): Call => kind === "lm" ? { tool: "publish", input: { what } } : { tool: "shell", input: { command: command() } };
  const update = (task: number, input: object): Call => ({ tool: "factory_task_update", input: { task, ...input } });
  const attempts: string[] = [], said: string[] = [];
  let current = 0, card = "", closing: Promise<unknown> | undefined;
  /** What backend-lead does in the case "first", and what its model waits for before it says so. */
  let first: { next(turn: Turn): Call | undefined; ready(turn: Turn): Promise<unknown> | undefined } | undefined;
  const model = modelService(turn => {
    const n = turn.results.length, last = turn.results.at(-1) ?? "";
    if (turn.agent === "orchestrator" && turn.reason === "approval_waiting") {
      attempts[n - 1] = last;
      return ([{ tool: "pending_approvals", input: {} }, { tool: "resolve_approval", input: { approvalId: card, decision: "approve" } }, update(current, { needsOwner: false })] as Call[])[n];
    }
    // The owner's own job arrives in their words, without a wake that names its task.
    if (alone && plan && turn.prompt.includes("Publish the report " + what)) return plan[n];
    if (turn.agent !== "backend-lead") return undefined;
    if (first) return first.next(turn);
    // A turn without a task has nothing to update. It makes its step and ends.
    // It opens the post that woke it first: LM gives a wake once more if the agent didn't look at it (task 1244).
    if (alone && turn.task === undefined) {
      const post = Number(/"queueWake":\{"post":(\d+)/.exec(turn.prompt)?.[1]), k = post ? n - 1 : n;
      if (k < 0) return { tool: "factory_board", input: { post } };
      if (k === 1) said.push(last);
      return k ? undefined : step();
    }
    if (plan) return plan[n];
    // The owner's late answer starts a turn, or it joins the one that is still running, after the result it came with.
    const joined = turn.results.findIndex(r => r.includes(APPROVAL_ANSWER_LABEL)), k = n - joined - 1;
    if (turn.reason === "owner_answer" || joined >= 0) {
      const answer = (joined < 0 ? turn.prompt : turn.results[joined]!).split("\n").filter(l => l.includes(APPROVAL_ANSWER_LABEL)).at(-1)!;
      const { decision } = JSON.parse(answer.slice(answer.indexOf(APPROVAL_ANSWER_LABEL) + APPROVAL_ANSWER_LABEL.length)).ownerAnswer;
      if (decision === "denied") return k ? undefined : update(current, { status: "done", result: "Not published: the owner said no." });
      if (k === 1) said.push(last);
      return [step(), update(current, { status: "done", result: "Published after the owner's answer." })][k];
    }
    if (n === 2) said.push(last);
    return n === 0 ? update(current, { status: "in_progress" }) : n === 1 ? step() : n === 2
      ? update(current, last.includes(WAITING) ? { status: "blocked", note: "Waits for the owner's approval of the publish step." } : { status: "done", result: "The step came back: " + last.slice(0, 80) }) : undefined;
  }, turn => turn.agent !== "backend-lead" ? undefined : first ? first.ready(turn) : turn.results.length === 3 ? closing : undefined);

  // Both programs' own settings, in the throwaway home. Claude Code starts in its ordinary permission mode, because its auto
  // mode asks a model about each command. The stub's address is in its environment: LM runs a coordinator without the
  // user's settings. Codex asks before each command that it does not know to be safe.
  const codexHome = join(root, "homes/stub"), base = { HOME: home, PATH: process.env.PATH!, USER: "t", TMPDIR: home, SHELL: "/bin/zsh", LANG: "en_US.UTF-8" };
  writeFileSync(join(home, "claude"), `#!/bin/zsh -f\nexport ANTHROPIC_BASE_URL=${model.url}\nexec ${Bun.which("claude")} "\${(@)argv/#%auto/default}"\n`, { mode: 0o700 });
  const part = (x: object) => Buffer.from(B(x)).toString("base64url"), auth = { chatgpt_plan_type: "pro", chatgpt_user_id: "u", chatgpt_account_id: "acc" };
  const jwt = [part({ alg: "none" }), part({ email: "t@example.test", exp: Math.floor(Date.now() / 1000) + 86_400, "https://api.openai.com/auth": auth }), "x"].join(".");
  writeFileSync(join(codexHome, "auth.json"), B({ OPENAI_API_KEY: null, tokens: { id_token: jwt, access_token: jwt, refresh_token: "stub", account_id: "acc" }, last_refresh: new Date().toISOString() }));
  writeFileSync(join(codexHome, "config.toml"), `openai_base_url = "${model.url}/v1"\nchatgpt_base_url = "${model.url}/backend-api/"\napproval_policy = "untrusted"\nsandbox_mode = "danger-full-access"\n[features]\nresponses_websockets = false\n`);

  type Host = { url: string; token: string; member: string; base: string; pid: number; end(signal: "SIGTERM" | "SIGKILL"): Promise<void> };
  const start = async (hold?: number): Promise<Host> => {
    const p = Bun.spawn([process.execPath, "--no-env-file", me, "--host"], { cwd: project, env: { ...base, ENGINE: engine, ...(hold ? { HOLD: String(hold) } : {}), ...(process.env.LM_SHOW ? { LM_SHOW: "1" } : {}) }, stdin: "ignore", stdout: "pipe", stderr: process.env.LM_SHOW ? "inherit" : "ignore" });
    const ready = JSON.parse(new TextDecoder().decode((await p.stdout.getReader().read()).value).split("\n")[0]!);
    return { ...ready, pid: p.pid, end: async signal => { p.kill(signal); await p.exited; } };
  };
  let h = await start(), code = 1;
  const http = async (method: string, path: string, body?: unknown, token: string | null = h.token) => {
    const r = await fetch(h.url + path, { method, headers: { ...(token ? { authorization: "Bearer " + token } : {}), "content-type": "application/json" }, ...(body ? { body: B(body) } : {}) });
    return { status: r.status, json: await r.json().catch(() => null) as Json };
  };
  const task = async (id: number) => (await http("GET", h.base + "/" + id)).json.task as Json;
  const press = (id: number, ask: string, answer: string, token?: string | null) => http("POST", `${h.base}/${id}/asks/${ask}/answer`, { answer }, token);
  const pending = async () => (await http("GET", "/approvals/pending?scope=factory")).json.approvals as Json[];
  const heard = (id: number) => model.turns().filter(t => t.agent === "orchestrator" && t.reason === "approval_waiting" && t.task === id).length;
  const published = () => existsSync(join(project, "published")) ? readFileSync(join(project, "published"), "utf8").trim().split("\n") : [];
  const begin = async (name: string, mine?: Call[], assignee = "backend-lead") => {
    what = name; plan = mine; attempts.length = said.length = 0;
    const made = await http("POST", h.base, { request: "Publish the report " + name, assignee, requestKey: crypto.randomUUID() });
    assert.ok(made.json?.task, B(made));
    return current = made.json.task.id as number;
  };
  const mention = (name: string): Call => ({ tool: "factory_board_write", input: { action: "post", title: "The report " + name, text: "@backend-lead can you publish it?", topic: "ideas", _intent: "Ask for the report" } });
  const shown = async () => ((await http("GET", h.base)).json.tasks as Json[]).filter(t => t.needsOwner);
  const asks = async (id: number) => {
    const t = await until("the card of task " + id, async () => { const t = await task(id); return t.needsOwner && t.ownerAsk ? t : undefined; }, 90_000);
    card = t.ownerAsk.id;
    return t;
  };
  const shows = (t: Json) => {
    const expected = kind === "lm" ? "publish\n" + B({ what }) : command();
    assert.deepEqual([t.ownerAsk.answers, t.ownerAsk.worker, t.ownerAsk.approval.tool], [["Approve", "Deny"], "backend-lead", kind === "lm" ? "publish" : kind === "codex" ? "codex.commandExecution" : "claude.Bash"]);
    assert.ok(t.ownerAsk.action.includes(expected), String(t.ownerAsk.action));
  };
  const idle = () => until("the worker to be idle", () => {
    const db = new Database(join(root, "agents", readdirSync(join(root, "agents"))[0]!, "agents.db"), { readonly: true });
    try { return db.query("SELECT 1 FROM jobs WHERE target='backend-lead' AND status IN ('queued','steering','running')").all().length === 0; } finally { db.close(); }
  });
  const finished = async (id: number, ran: boolean) => {
    const { task: t, result } = await until("task " + id + " is done", async () => { const { json } = await http("GET", h.base + "/" + id); return json.task.status === "done" ? json : undefined; }, 90_000);
    assert.deepEqual([t.needsOwner, t.ownerAsk, await pending()], [false, undefined, []]);
    // A task is done a little before its turn is over. A host that stops in between gives the worker that turn again,
    // and the model here would play the next case's calls in it.
    await idle();
    assert.equal(published().filter(l => l === what).length, ran ? 1 : 0);
    return { result };
  };
  const answered = async (part: "joins" | "waits" | "killed") => {
    const got: string[] = [], again: boolean[] = [], ids = new Map<string, number>(), holds = new Map<string, { promise: Promise<void>; resolve(): void }>(), seen = new Set<string>();
    const hold = (name: string) => { holds.set(name, Promise.withResolvers()); return () => { holds.get(name)!.resolve(); holds.delete(name); }; };
    const answers = (text: string) => text.split("\n").filter(l => l.includes(ANSWER_LABEL + "{")).map(l => JSON.parse(l.slice(l.indexOf(ANSWER_LABEL) + ANSWER_LABEL.length)).ownerAnswer as Json);
    const nameOf = (turn: Turn) => [...ids].find(([, id]) => id === turn.task)?.[0] ?? [...turn.prompt.matchAll(/report (first-\w+)/g)].at(-1)?.[1] ?? "";
    const inbox: Call = { tool: "factory_inbox", input: {} };
    first = {
      next(turn) {
        const n = turn.results.length, resumed = turn.prompt.includes("cut off your last turn"), own = turn.reason === "owner_answer", name = resumed ? "first-killed" : nameOf(turn), id = ids.get(name)!;
        const joined = turn.results.flatMap(answers), started = own ? answers(turn.prompt) : [];
        if (!seen.has(turn.id)) { seen.add(turn.id); got.push((resumed ? "goes on " : own ? "answer " : "job ") + name); again.push(...started.map(a => !!a.again)); }
        if (joined.length && !seen.has(turn.id + "+")) { seen.add(turn.id + "+"); got.push("+answer " + name); again.push(...joined.map(a => !!a.again)); }
        const done = turn.results.some(r => r.includes('"status":"done"') && r.includes('"id":' + id));
        if (done) return undefined;
        if (joined.length || started.length) return update(id, { status: "done", result: "Published after the owner's answer." });
        if (resumed) return n < 3 ? inbox : undefined;
        if (/first-(joins|asks|killed)/.test(name)) return n === 0 ? { tool: "factory_ask_owner", input: { task: id, action: "Publish the report " + name, changes: "Everyone can read it", canUndo: false, request: "ask-" + name } }
          : name === "first-asks" ? undefined : n < 3 ? inbox : undefined;
        return n === 0 ? inbox : update(id, { status: "done", result: "Done." });
      },
      ready: turn => {
        const name = nameOf(turn), n = turn.results.length;
        return turn.results.some(r => r.includes(ANSWER_LABEL + "{")) ? holds.get(name + "+")?.promise : n === (/joins|killed/.test(name) ? 1 : 0) ? holds.get(name)?.promise : undefined;
      },
    } as typeof first;
    const give = async (name: string) => {
      // Known before its turn starts.
      const made = await http("POST", h.base, { request: "Publish the report " + name, assignee: "backend-lead", requestKey: crypto.randomUUID() });
      ids.set(name, current = made.json.task.id); what = name;
      return current;
    };
    const yes = async (id: number) => { await asks(id); assert.equal((await press(id, card, "Approve")).status, 200); };
    const over = (id: number) => until("task " + id + " is done", async () => (await task(id)).status === "done");

    if (part === "joins") {
      const free = hold("first-joins"), id = await give("first-joins");
      await yes(id);
      await Bun.sleep(500);
      free();
      await over(id); await idle();
      assert.deepEqual([got.splice(0), again.splice(0)], [["job first-joins", "+answer first-joins"], [false]]);
      pass("Approve on an ask while its turn runs: the answer joins that turn, once");
    } else if (part === "waits") {
      const id = await give("first-asks");
      await asks(id); await idle();
      const free = hold("first-other");
      const other = await give("first-other");
      await until("the other job's turn", () => got.includes("job first-other"));
      const older = [await give("first-older1"), await give("first-older2")];
      await yes(id);
      await Bun.sleep(500);
      free();
      for (const t of [other, id, ...older]) await over(t);
      await idle();
      assert.deepEqual([got.splice(0), again.splice(0)], [["job first-asks", "job first-other", "answer first-asks", "job first-older1", "job first-older2"], [false]]);
      pass("Approve while another job runs and two older jobs wait: the answer starts the very next turn, once");
    } else {
      const free = hold("first-killed");
      hold("first-killed+");
      const id = await give("first-killed");
      await yes(id);
      await Bun.sleep(500);
      free();
      await until("the answer in the turn", () => got.includes("+answer first-killed"));
      await h.end("SIGKILL");
      holds.delete("first-killed+");
      h = await start();
      await over(id); await idle();
      assert.equal(got[0], "job first-killed");
      assert.deepEqual(again.splice(0), [false, true]);
      pass("the host was killed after the answer had joined a turn: " + B(got.splice(0)) + ", the second time with the note not to do the step twice");
    }
    first = undefined;
  };
  const cases: Record<string, () => Promise<void>> = {
    async deny() {
      const id = await begin("deny"), t = await asks(id);
      shows(t);
      assert.equal((await press(id, card, "Deny")).status, 200);
      await finished(id, false);
      assert.match(said[0]!, /declined|denied|rejected/i);
      pass(`Deny on the card: the waiting call is told "${said[0]!.split("\n")[0]!.slice(0, 90)}", nothing ran, the worker went on and the card left`);
    },
    async approve() {
      const id = await begin("approve"), t = await asks(id), at = performance.now();
      shows(t);
      pass("the card shows the exact call: " + B(t.ownerAsk.action));
      // Nobody but the owner.
      for (const [who, token] of [["no token", null], ["a teammate", h.member], ["a guess", "guess"]] as const) assert.ok([401, 403, 404].includes((await press(id, card, "Approve", token)).status), who);
      await Bun.sleep(100_000);
      assert.equal(heard(id), 0, "not before two minutes");
      await until("the coordinator's wake", () => heard(id) && attempts.length === 3, 60_000);
      const after = since(at);
      assert.ok(attempts[0]!.includes(card), attempts[0]!);
      assert.match(attempts[1]!, /no owner decision for/);
      assert.match(attempts[2]!, /waits for the owner's approval/);
      await Bun.sleep(30_000);
      assert.equal(heard(id), 1);
      assert.deepEqual([(await task(id)).ownerAsk?.id, published().includes(what)], [card, false]);
      pass(`the coordinator is woken once, ${after} after the card. It sees the approval; its own answer and clearing the flag are refused. So are requests without the owner's token and with a teammate's`);
      assert.equal((await press(id, card, "Approve")).status, 200);
      await finished(id, true);
      assert.equal(heard(id), 1);
      pass("Approve on the card: the waiting call ran once, the worker went on, the card left");
    },
    async restart() {
      for (const signal of ["SIGTERM", "SIGKILL"] as const) {
        const id = await begin("restart-" + signal), t = await asks(id);
        await h.end(signal);
        h = await start();
        const again = await until("the card after the restart", async () => { const t = await task(id); return t.ownerAsk ? t : undefined; });
        assert.deepEqual([again.needsOwner, again.ownerAsk.id, again.ownerAsk.action], [true, card, t.ownerAsk.action]);
        assert.equal((await press(id, card, "Approve")).status, 200);
        await finished(id, true);
        pass(`the host ended with ${signal} and started again while the call waited: the same card, Approve, the step ran once, the task is done`);
      }
    },
    async late() {
      const id = await begin("late"), at = performance.now();
      await asks(id);
      const t = await until("the worker blocks its task", async () => { const t = await task(id); return t.status === "blocked" ? t : undefined; }, 6 * 60_000);
      assert.ok(said[0]!.includes(WAITING), said[0]!);
      assert.deepEqual([t.needsOwner, t.ownerAsk.id], [true, card]);
      pass(`after ${since(at)} without an answer the call returns "${said[0]!.split("\n")[0]!.slice(0, 200)}", the worker marks the task blocked and ends its turn. The card stays`);
      await Bun.sleep(Math.max(0, 10 * 60_000 - (performance.now() - at)));
      assert.deepEqual([(await task(id)).ownerAsk?.id, heard(id), published().includes(what)], [card, 1, false]);
      const answered = since(at);
      assert.equal((await press(id, card, "Approve")).status, 200);
      await finished(id, true);
      assert.deepEqual([model.turns().filter(t => t.agent === "backend-lead" && t.reason === "owner_answer" && t.task === id).length, heard(id)], [1, 1]);
      pass(`Approve after ${answered}, long after the turn: the worker is woken once with the answer, the same call runs once without a new question, the card left. The coordinator heard once`);
    },
    async ended() {
      await h.end("SIGTERM");
      h = await start(5000);
      const id = await begin("ended");
      await asks(id);
      await until("the worker blocks its task", async () => (await task(id)).status === "blocked");
      await idle();
      assert.equal((await press(id, card, "Deny")).status, 200);
      const t = await finished(id, false);
      assert.match(B(t.result), /the owner said no/);
      pass("Deny after the turn has ended: the worker is woken with the no, nothing ran, the card left");
      await h.end("SIGTERM");
      h = await start();
    },
    async joins() {
      await h.end("SIGTERM");
      h = await start(5000);
      const id = await begin("joins"), end = Promise.withResolvers<void>();
      closing = end.promise;
      await asks(id);
      await until("the worker blocks its task", async () => (await task(id)).status === "blocked");
      await Bun.sleep(1000);
      assert.equal((await press(id, card, "Approve")).status, 200);
      await Bun.sleep(1000);
      closing = undefined;
      end.resolve();
      await finished(id, true);
      const own = model.turns().filter(t => t.agent === "backend-lead" && t.reason === "owner_answer" && t.task === id).length;
      pass("Approve while the model writes the last words of its turn: the answer " + (own ? "starts a turn of its own" : "joins that turn") + ", the same call runs once without a new question, the card left");
      await h.end("SIGTERM");
      h = await start();
    },
    /** The owner answers an ask while its turn runs. */
    first: () => answered("joins"),
    /** The same while another job runs and older ones wait. */
    firstWaits: () => answered("waits"),
    /** The host is killed after the answer has joined a turn. */
    firstKilled: () => answered("killed"),
    /** The short form: the call returns after 5 seconds and gets its card then. */
    /** The same command in another folder is another action (task 1505). Each folder has a script of the same name that
     *  writes down where it ran. */
    async folder() {
      if (kind === "lm") return;
      await h.end("SIGTERM");
      const sub = join(project, "sub"), other = join(project, "other"), link = join(project, "link"), ran = join(home, "ran"), codex = kind === "codex";
      const script = (dir: string, name: string) => { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, "step.sh"), `#!/bin/sh\necho ${name} >> ${ran}\n`, { mode: 0o755 }); };
      const point = (to: string) => { rmSync(link, { force: true }); symlinkSync(to, link); };
      // Moving is allowed, so only the step itself asks.
      writeFileSync(join(home, ".claude/settings.json"), B({ permissions: { allow: ["Bash(pushd *)", "Bash(cd *)"] } }));
      h = await start(3000);
      const go = (dir?: string): Call => ({ tool: "shell", input: { command: "./step.sh", ...(codex && dir ? { workdir: join(project, dir) } : {}) } });
      const move = (command: string): Call[] => codex ? [] : [{ tool: "shell", input: { command } }];
      const runs = () => existsSync(ran) ? readFileSync(ran, "utf8").trim().split("\n").filter(Boolean) : [];
      const wrong: string[] = [];
      type Case = { name: string; before: Call[]; card: string; between?: () => void; after: Call[]; runs: string; again?: string; waits?: true };
      const all: Case[] = [
        { name: "the same folder", before: [go()], card: project, after: [...move("cd sub"), ...move("cd .."), go()], runs: "project" },
        { name: codex ? "another folder" : "another folder, reached with pushd", before: [go()], card: project, after: [...move("pushd sub"), go("sub")], runs: "", again: sub },
        { name: "a link that leads elsewhere by then", before: [...move("cd link"), go("link")], card: codex ? link : sub, between: () => point("other"), after: [...move("cd link"), go("link")], runs: "", again: codex ? link : other },
        { name: "a folder that was replaced", before: [...move("cd sub"), go("sub")], card: sub, between: () => { rmSync(sub, { recursive: true }); script(sub, "replaced"); }, after: [...move("cd sub"), go("sub")], runs: "", again: sub },
        { name: "the call still waits, after a move", before: [...move("pushd sub"), go("sub")], card: sub, after: [], runs: "sub", waits: true },
        { name: "the call still waits, and its folder is replaced", before: [...move("cd sub"), go("sub")], card: sub, between: () => { rmSync(sub, { recursive: true }); script(sub, "replaced"); }, after: [], runs: "", waits: true },
      ];
      for (const c of all) {
        rmSync(ran, { force: true }); rmSync(sub, { recursive: true, force: true });
        script(project, "project"); script(sub, "sub"); script(other, "other"); point("sub");
        let id = 0, ended = 0;
        first = { ready: () => undefined, next(turn) {
          const n = turn.results.length, calls = turn.reason === "owner_answer" ? c.after : c.before;
          return [...calls, update(id, turn.reason === "owner_answer" || c.waits ? { status: "done", result: "Over." } : { status: "blocked", note: "Waits." })][n] ?? void (ended++);
        } };
        if (c.waits) { await h.end("SIGTERM"); h = await start(60_000); }
        const problems: string[] = [], check = (ok: boolean, text: string) => { if (!ok) problems.push(text); };
        const made = await http("POST", h.base, { request: "Run the step: " + c.name, assignee: "backend-lead", requestKey: crypto.randomUUID() });
        id = current = made.json.task.id;
        const asked = (await asks(id)).ownerAsk.action as string, old = card;
        check(asked.includes("cwd: " + c.card + "\n"), "the card says " + B(asked.split("\n")[0]) + ", not " + c.card);
        if (!c.waits) { await until("the worker blocks its task", async () => (await task(id)).status === "blocked"); await idle(); }
        c.between?.();
        assert.equal((await press(id, old, "Approve")).status, 200);
        let second: Json;
        await until("the end", async () => { const t = await task(id); second = t.ownerAsk && t.ownerAsk.id !== old ? t.ownerAsk : undefined; return second || t.status === "done"; }, 60_000);
        check(!!second === !!c.again, second ? "a new card" : "no new card");
        if (second) {
          if (c.again) check(second.action.includes("cwd: " + c.again + "\n"), "the new card says " + B(second.action.split("\n")[0]) + ", not " + c.again);
          assert.equal((await press(id, second.id, "Deny")).status, 200);
        }
        await until("the task is done", async () => (await task(id)).status === "done"); await idle();
        check(runs().join() === c.runs, "ran in: " + (runs().join() || "nowhere") + ", expected: " + (c.runs || "nowhere"));
        if (problems.length) { wrong.push(c.name); console.log(`WRONG ${kind}: ${c.name}: ${problems.join("; ")}`); }
        else pass(`a yes for ./step.sh, then ${c.name}: ${c.again ? "it does not count, and a new card names the folder" : c.runs ? "it ran once, in the folder on the card" : "it did not run"}`);
      }
      first = undefined;
      await h.end("SIGTERM");
      rmSync(join(home, ".claude/settings.json"));
      h = await start();
      assert.deepEqual(wrong, []);
    },
    async aloneEnded() {
      await h.end("SIGTERM");
      h = await start(5000);
      alone = true;
      for (const answer of ["Approve", "Deny"]) {
        const first = await begin("alone-ended-" + answer, undefined, "orchestrator");
        plan = [mention(what), update(first, { status: "done", result: "Asked." })];
        const t = await until("the card", async () => (await shown())[0], 90_000);
        current = t.id; card = t.ownerAsk.id; plan = undefined;
        shows(t);
        await until("the call to return", () => said.length);
        assert.ok(said[0]!.includes(WAITING), said[0]!);
        await idle();
        await h.end("SIGKILL");
        h = await start(5000);
        assert.deepEqual((await until("the card after the restart", async () => (await shown())[0])).ownerAsk.id, card);
        assert.equal((await press(current, card, answer)).status, 200);
        await finished(current, answer === "Approve");
        assert.equal(model.turns().filter(t => t.agent === "backend-lead" && t.reason === "owner_answer" && t.task === current).length, 1);
        pass(`a board mention, no task: the call returned, the host was killed and started again, then ${answer}: the agent is woken once, the call ${answer === "Approve" ? "ran once" : "did not run"}, the task is closed`);
      }
      alone = false;
      await h.end("SIGTERM");
      h = await start();
    },
    async alone() {
      alone = true;
      /** The agent asks in a turn that a mention on the board or its own wake-up started, and the owner gets a card. */
      const asked = async (from: "a board mention" | "its own wake-up", name: string) => {
        const board = from === "a board mention", calls: Call[] = [board
          ? mention(name)
          : { tool: "monitors", input: { action: "create", reason: "publish the report", at: new Date(Date.now() + 100_000).toISOString() } }];
        const first = await begin(name, calls, board ? "orchestrator" : undefined);
        calls.push(update(first, { status: "done", result: "Asked." }));
        await until("the first job", async () => (await task(first)).status === "done");
        await until("the request", async () => (await pending()).length, 150_000);
        const at = performance.now();
        await Bun.sleep(100_000);
        assert.deepEqual([(await shown()).length, said.length], [0, 0], "no card before two minutes");
        const t = await until("the card", async () => (await shown())[0], 40_000), after = since(at);
        current = t.id; card = t.ownerAsk.id; plan = undefined;
        shows(t);
        assert.deepEqual([t.title, t.assignee, (await shown()).length, (await pending()).length], ["Backend Lead asks for an approval", "backend-lead", 1, 1]);
        await until("the coordinator's wake", () => heard(current) && attempts.length === 3, 60_000);
        assert.match(attempts[1]!, /no owner decision for/);
        for (const token of [null, h.member, "guess"]) assert.ok([401, 403, 404].includes((await press(current, card, "Approve", token)).status));
        pass(`${from}, no task: the owner gets the card with the exact call ${after} after the request, and the coordinator hears`);
        return at;
      };
      for (const answer of ["Approve", "Deny"]) {
        await asked("a board mention", "alone-" + answer);
        assert.equal((await press(current, card, answer)).status, 200);
        await finished(current, answer === "Approve");
        assert.equal(heard(current), 1);
        if (answer === "Deny") assert.match(said[0]!, /declined|denied|rejected/i);
        pass(`${answer} while the call waits: it ${answer === "Approve" ? "ran once" : "did not run"}, the host closed the task, the card left, the coordinator heard once`);
      }
      const at = await asked("its own wake-up", "alone-late");
      await until("the call to return", () => said.length, 4 * 60_000);
      assert.ok(said[0]!.includes(WAITING), said[0]!);
      await idle();
      pass(`after ${since(at)} without an answer the call returns "${said[0]!.split("\n")[0]!.slice(0, 80)}", and the agent is free`);
      const before = await task(current);
      await h.end("SIGKILL");
      h = await start();
      const again = await until("the card after the restart", async () => (await shown())[0]);
      assert.deepEqual([again.id, again.ownerAsk.id, again.ownerAsk.action], [current, card, before.ownerAsk.action]);
      assert.equal((await press(current, card, "Approve")).status, 200);
      await finished(current, true);
      assert.deepEqual([model.turns().filter(t => t.agent === "backend-lead" && t.reason === "owner_answer" && t.task === current).length, heard(current)], [1, 1]);
      pass("the host ended with SIGKILL after the turn and started again: the same card, Approve, the agent is woken once, the same call ran once, the task is closed, the coordinator heard once");
      alone = false;
    },
    async mate() {
      const calls: Call[] = [{ tool: "issues", input: { query: "northwind" } }], id = await begin("mate", calls), at = performance.now(), label = "Waiting for Teammate";
      plan!.push(update(id, { status: "done", result: "Went on without the issues." }));
      const waits = await until("whom the job waits for", async () => { const { json } = await http("GET", h.base + "/" + id); return json.task.message.label === label ? json : undefined; });
      assert.deepEqual([waits.task.needsOwner, waits.task.ownerAsk, await pending()], [false, undefined, []]);
      assert.ok(!B(waits).includes("northwind"));
      const ended = await until("the call to end", async () => (await task(id)).message.label !== label, Number(process.env.MATE_WAIT ?? 12 * 60_000)).catch(() => false);
      const after = since(at);
      if (!ended) {
        const db = new Database(join(root, "broker.db"), { readonly: true }), { id: open } = db.query("SELECT id FROM approvals ORDER BY id DESC LIMIT 1").get() as { id: string };
        db.close();
        assert.equal((await http("POST", "/approvals/" + open + "/resolve", { resolution: "denied" }, h.member)).status, 200);
      }
      await finished(id, false);
      assert.ok(!published().includes("issues"));
      const told = model.turns().filter(t => t.agent === "backend-lead").at(-1)!.results[0]!;
      pass(ended ? `nobody answered a call to a teammate's service: it ended after ${after}, the card with it, and nothing ran. The agent reads "${told.split("\n")[0]!.slice(0, 200)}" and goes on`
        : `nobody answered a call to a teammate's service: it still waited after ${after}, and so did the job. Their no then reached it`);
    },
    async worktree() {
      if (kind !== "claude") return;
      const inside = join(project, ".worktrees/a"), outside = join(home, "outside"), pwd: Call = { tool: "shell", input: { command: "pwd" } };
      const calls: Call[] = [{ tool: "EnterWorktree", input: { path: inside } }, pwd, { tool: "ExitWorktree", input: { action: "keep" } }, pwd, { tool: "EnterWorktree", input: { path: outside } }, pwd];
      const id = await begin("worktree", calls);
      plan!.push(update(id, { status: "done", result: "Looked at both worktrees." }));
      const t = await asks(id);
      assert.deepEqual([t.ownerAsk.approval.tool, t.ownerAsk.action.includes(outside)], ["claude.EnterWorktree", true]);
      const so = model.turns().filter(x => x.agent === "backend-lead").at(-1)!.results;
      assert.deepEqual([so.length, so[1], so[3]], [4, inside, project]);
      pass("EnterWorktree and ExitWorktree in .worktrees need no approval. Outside, the owner is asked");
      assert.equal((await press(id, card, "Deny")).status, 200);
      await finished(id, false);
      const end = model.turns().filter(x => x.agent === "backend-lead").at(-1)!.results;
      assert.equal(end[5], project);
      pass("Deny: the agent stays where it was");
    },
  };
  try {
    for (const [name, run] of Object.entries(cases)) if (!only.length || only.includes(name)) await run();
    code = 0;
  } catch (e) {
    console.log("FAIL " + kind + ": " + (e as Error).stack);
    if (current) console.log(B((await http("GET", h.base + "/" + current).catch(() => undefined))?.json ?? "no answer").slice(0, 3000));
  }
  await h.end("SIGTERM");
  process.exit(code);
}

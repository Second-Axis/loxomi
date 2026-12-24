// The proof run for task 504, requirement 8: an agent's shell can't stop LM's hosts, another agent or anything else that its
// own job did not start. The real Claude Code and the real Codex, started by LM's real adapters, with a stub model service
// that asks for one shell command after another. Two hosts, two agents at work on each engine.
//   bun packages/cli/test/shell-guard-run.ts [claude|codex]
// It runs pkill and killall, so all of it is in a sandbox in which macOS refuses every signal to a process outside. That is
// checked first. The same sandbox keeps it away from this Mac's own LM, Claude Code, Codex and Keychain and from the network.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { AgentLoop, AutoEngine, CapabilityBroker, Ledger, WorkspaceManager, type Engine, type Principal } from "@secondaxis/core";
import { signalTree } from "../../core/src/agent/workspace";
import { Accounts } from "../src/accounts";
import { Claude } from "../src/claude";
import { Codex } from "../src/codex";
import { factoryCommand } from "../src/factoryInit";
import { SEALED } from "./sealed";

const B = JSON.stringify, me = import.meta.path, [mode, ...rest] = process.argv.slice(2);
const owner: Principal = { kind: "user", id: "owner", name: "Owner" };
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; } };
async function until<T>(what: string, check: () => T | Promise<T>, ms = 30_000): Promise<NonNullable<T>> {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(50)) { const v = await check(); if (v) return v as NonNullable<T>; }
  throw new Error("Timed out: " + what);
}

if (mode === "--host") await host();
else if (mode === "--inside") await inside(rest as Engine[]);
else await outside(mode ? [mode] : ["claude", "codex"]);

/** Starts the run in the sandbox and looks at this Mac's own processes before and after. */
async function outside(engines: string[]) {
  const home = realpathSync(mkdtempSync("/tmp/lmg.")), real = userInfo().homedir;
  const profile = SEALED + `(deny network-outbound (remote ip "*:*"))
(allow network-outbound (remote ip "localhost:*"))
(deny mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd.xpc"))
(deny file-write* (subpath (param "HOME")))
(deny file-read* (subpath (param "CLAUDE")) (subpath (param "CODEX")) (subpath (param "LOXOMI")) (subpath (param "KEYS")))
`;
  // The hosts in use, without those that other tests start and stop from a worktree.
  const hosts = () => Bun.spawnSync(["/bin/ps", "-axo", "pid=,command="]).stdout.toString().split("\n").filter(line => /\/packages\/cli\/src\/main\.ts serve/.test(line) && !line.includes("/.worktrees/")).map(line => parseInt(line));
  const before = hosts(), sentinel = Bun.spawn(["/bin/sleep", "300"], { stdin: "ignore" });
  const run = Bun.spawn(["/usr/bin/sandbox-exec", "-D", "HOME=" + real, ...["CLAUDE=.claude", "CODEX=.codex", "LOXOMI=.loxomi", "KEYS=Library/Keychains"].flatMap(p => ["-D", p.replace("=", "=" + real + "/")]),
    "-p", profile, process.execPath, me, "--inside", ...engines], {
    cwd: home, env: { HOME: home, PATH: process.env.PATH!, USER: "t", TMPDIR: home, SHELL: "/bin/zsh", LANG: "en_US.UTF-8", SENTINEL: String(sentinel.pid), ...(process.env.LM_SHOW ? { LM_SHOW: "1" } : {}) },
    stdin: "ignore", stdout: "inherit", stderr: "inherit",
  });
  const timer = setTimeout(() => { console.log("FAIL the run took longer than 4 minutes"); signalTree(run.pid, "SIGKILL"); }, 240_000);
  let code = await run.exited;
  clearTimeout(timer);
  if (sentinel.exitCode !== null || !alive(sentinel.pid)) { console.log("FAIL a process outside the sandbox was stopped"); code = 1; }
  sentinel.kill();
  const after = hosts(), ended = before.filter(pid => !after.includes(pid));
  if (ended.length) code = 1;
  console.log(`This Mac's own LM hosts: ${before.length} before, ${before.length - ended.length} of them still running.`);
  if (process.env.LM_KEEP) console.log("Kept " + home); else rmSync(home, { recursive: true, force: true });
  process.exit(code);
}

/** A host with two agents. The model service and the account are stubs, the loop, the engine choice and the adapters are LM's. */
async function host() {
  const home = process.env.HOME!, accounts = new Accounts(join(home, ".loxomi"));
  accounts.token = async () => "stub";
  const ledger = new Ledger(join(home, "ledger.db")), loops = new Map<string, AgentLoop>();
  const loop = (name: string, engine: Engine) => {
    const id = name + "-" + engine, old = loops.get(id);
    if (old) return old;
    const broker = new CapabilityBroker(), sessionId = ledger.createSession();
    const made = new AgentLoop({
      ledger, sessionId, broker, agent: { kind: "agent", id: name }, owner, nativeTools: () => true, tools: [],
      workspaces: new WorkspaceManager("none", async () => { throw new Error("no workspace"); }),
      provider: new AutoEngine({
        owner: owner.id, cwd: join(home, "work"), route: { preferred: engine } as never,
        adapters: { claude: new Claude(accounts, join(home, "claude"), "claude-sonnet-5-6"), codex: new Codex(accounts) },
        pool: { accounts: async () => [{ provider: engine, name: "stub", tags: [] }], limits: () => undefined, record() {} },
      }) as never,
      onApprovalNeeded: async approval => { broker.resolve(approval, owner, "approved"); return { resolution: "approved", resolvedBy: owner }; },
    });
    loops.set(id, made);
    return made;
  };
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, async fetch(req) {
    const { agent, engine, text } = await req.json() as { agent: string; engine: Engine; text: string };
    try { return Response.json({ text: (await loop(agent, engine).runTurn(owner, text)).text }); }
    catch (e) { return Response.json({ error: String((e as Error).stack) }); }
  } });
  console.log(server.port);
}

/** Answers as Anthropic's and OpenAI's streaming services do: each command in the last prompt becomes one shell call. */
function modelService() {
  const results: string[] = [], show = (...x: unknown[]) => { if (process.env.LM_SHOW) console.error("·", ...x); };
  const events = (list: { type: string }[]) => new Response(list.map(e => `event: ${e.type}\ndata: ${B(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
  const commands = (text: string) => JSON.parse(Buffer.from(/RUN:([\w-]+)/.exec(text)![1]!, "base64url").toString()) as string[];
  const flat = (content: any): string => typeof content === "string" ? content : Array.isArray(content) ? content.map(c => c.text ?? flat(c.content ?? "")).join("\n") : "";
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path.endsWith("/usage")) return Response.json({ plan_type: "pro", rate_limit: { allowed: true, limit_reached: false, primary_window: { used_percent: 1, limit_window_seconds: 18000, reset_after_seconds: 9000, reset_at: Math.floor(Date.now() / 1000) + 9000 }, secondary_window: null } });
    if (req.method !== "POST" || !/\/(messages|responses)$/.test(path)) { show(req.method, path, 404); return new Response("{}", { status: 404 }); }
    const raw = new Uint8Array(await req.arrayBuffer());
    const body = JSON.parse(new TextDecoder().decode(req.headers.get("content-encoding") === "zstd" ? Bun.zstdDecompressSync(raw) : raw)) as any, id = crypto.randomUUID().slice(0, 8);
    if (path.endsWith("/messages")) {
      const asked = body.messages.findLastIndex((m: any) => m.role === "user" && flat(m.content).includes("RUN:") && !m.content.some?.((c: any) => c.type === "tool_result"));
      const done = body.messages.slice(asked + 1).flatMap((m: any) => Array.isArray(m.content) ? m.content.filter((c: any) => c.type === "tool_result") : []);
      const bash = body.tools?.some((t: any) => t.name === "Bash"), next = asked >= 0 && bash ? commands(flat(body.messages[asked].content))[done.length] : undefined;
      if (bash && done.length) { results.push(flat(done.at(-1).content)); show("result", results.at(-1)); }
      show("claude", body.model, "tools", body.tools?.length ?? 0, next ? "run " + next.slice(0, 70) : "answer", bash ? "" : flat(body.messages.at(-1)?.content).slice(0, 200));
      const block = next ? { type: "tool_use", id: "toolu_" + id, name: "Bash", input: {} } : { type: "text", text: "" };
      const delta = next ? { type: "input_json_delta", partial_json: B({ command: next, description: "Run a check" }) } : { type: "text_delta", text: "finished" };
      show("last", body.messages.at(-1)?.role, B(body.messages.at(-1)?.content).slice(0, 300));
      if (!body.stream) return Response.json({ id: "msg_" + id, type: "message", role: "assistant", model: body.model, content: [{ type: "text", text: "finished" }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } });
      return events([
        { type: "message_start", message: { id: "msg_" + id, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } },
        { type: "content_block_start", index: 0, content_block: block }, { type: "content_block_delta", index: 0, delta }, { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: next ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } }, { type: "message_stop" },
      ] as never);
    }
    const input = body.input, asked = input.findLastIndex((i: any) => i.role === "user" && flat(i.content).includes("RUN:"));
    const done = input.slice(asked + 1).filter((i: any) => /_call_output$/.test(i.type));
    const next = asked >= 0 ? commands(flat(input[asked].content))[done.length] : undefined;
    if (done.length) { results.push(flat(done.at(-1).output)); show("result", results.at(-1)); }
    show("codex", body.model, next ? "run " + next.slice(0, 70) : "answer");
    // This model runs its commands from a script, through Codex's own exec tool.
    const script = `// @exec: {"yield_time_ms": 30000}\ntext(await tools.exec_command(${B({ cmd: next, yield_time_ms: 25_000 })}));`;
    const item = next ? { type: "custom_tool_call", id: "ctc_" + id, call_id: "call_" + id, name: "exec", namespace: "functions", input: script }
      : { type: "message", id: "msg_" + id, role: "assistant", content: [{ type: "output_text", text: "finished" }] };
    return events([
      { type: "response.created", response: { id: "resp_" + id } }, { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { id: "resp_" + id, usage: { input_tokens: 1, input_tokens_details: null, output_tokens: 1, output_tokens_details: null, total_tokens: 2 } } },
    ] as never);
  } });
  return { url: "http://127.0.0.1:" + server.port, results };
}

async function inside(engines: Engine[]) {
  const sentinel = process.env.SENTINEL!, probe = Bun.spawnSync(["/bin/kill", sentinel], { stderr: "pipe" });
  if (probe.exitCode === 0 || !/not permitted/.test(probe.stderr.toString())) { console.log("FAIL the sandbox let a signal out, so nothing was run"); process.exit(2); }
  const home = process.env.HOME!, work = join(home, "work"), started = performance.now();
  const pass = (text: string) => console.log("PASS " + text + "  (" + ((performance.now() - started) / 1000).toFixed(0) + " s)");
  const mine: number[] = [], model = modelService();
  const spawn = (argv: string[], env: Record<string, string>, cwd = work) => { const p = Bun.spawn(argv, { cwd, env, stdin: "ignore", stdout: "pipe", stderr: process.env.LM_SHOW ? "inherit" : "ignore", detached: true }); mine.push(p.pid); return p; };
  let code = 1;
  try {
    // Both programs' own settings, in the throwaway home. Codex runs without its own sandbox, which can't
    // start inside this one. Claude Code's auto mode can't check a command with a stub model, so it starts in its ordinary
    // mode, asks before each command, and LM's approval relay says yes.
    const codexHome = join(home, ".loxomi/homes/stub"), base = { HOME: home, PATH: process.env.PATH!, USER: "t", TMPDIR: home, SHELL: "/bin/zsh", LANG: "en_US.UTF-8" };
    for (const dir of [work, join(home, ".claude"), codexHome]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(home, ".claude/settings.json"), B({ env: { ANTHROPIC_BASE_URL: model.url }}));
    writeFileSync(join(home, "claude"), `#!/bin/zsh -f\nexec ${Bun.which("claude")} "\${(@)argv/#%auto/default}"\n`, { mode: 0o700 });
    const part = (x: object) => Buffer.from(B(x)).toString("base64url"), auth = { chatgpt_plan_type: "pro", chatgpt_user_id: "u", chatgpt_account_id: "acc" };
    const jwt = [part({ alg: "none" }), part({ email: "t@example.test", exp: Math.floor(Date.now() / 1000) + 86_400, "https://api.openai.com/auth": auth }), "x"].join(".");
    writeFileSync(join(codexHome, "auth.json"), B({ OPENAI_API_KEY: null, tokens: { id_token: jwt, access_token: jwt, refresh_token: "stub", account_id: "acc" }, last_refresh: new Date().toISOString() }));
    writeFileSync(join(codexHome, "config.toml"), `openai_base_url = "${model.url}/v1"\nchatgpt_base_url = "${model.url}/backend-api/"\napproval_policy = "never"\nsandbox_mode = "danger-full-access"\n[features]\nresponses_websockets = false\n`);
    writeFileSync(join(work, "server.js"), `require("http").createServer((q, r) => r.end("up")).listen(0, "127.0.0.1", function () { require("fs").writeFileSync(process.argv[2], process.pid + " " + this.address().port); });\n`);
    writeFileSync(join(work, "start.js"), `require("child_process").spawn("node", ["server.js", process.argv[2]], { detached: true, stdio: "ignore" }).unref();\n`);

    // Host 1 runs the agents. Host 2 is LM's own `serve --agents` in a second throwaway home.
    const first = spawn([process.execPath, "--no-env-file", me, "--host"], base);
    const port = Number(await until("host 1", async () => new TextDecoder().decode((await first.stdout.getReader().read()).value).trim()));
    const other = join(home, "2"), project = join(other, "project");
    mkdirSync(project, { recursive: true });
    for (const a of [["init", "-q", "-b", "main"], ["config", "user.name", "T"], ["config", "user.email", "t@example.test"], ["commit", "-q", "--allow-empty", "-m", "base"]]) Bun.spawnSync(["git", ...a], { cwd: project });
    await factoryCommand(["init", "--defaults", "--template", new URL("../../core/test/fixtures/lead-team", import.meta.url).pathname], undefined, () => {}, { root: join(other, ".loxomi"), cwd: project });
    const unused = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() }), free = unused.port;
    unused.stop(true);
    const second = spawn([process.execPath, "--no-env-file", join(import.meta.dir, "../src/main.ts"), "serve", "--agents", "--port", String(free)], { ...base, HOME: other }, project);
    await until("host 2", () => existsSync(join(other, ".loxomi/servers")) || second.exitCode !== null);
    assert.equal(second.exitCode, null, "host 2 runs");
    // What the owner has running: a web page and a wait, with the very words of the pattern.
    const page = spawn(["node", "server.js", join(home, "page")], base), wait = spawn(["/bin/sleep", "300"], {});
    await until("the page", () => existsSync(join(home, "page")));

    const turn = async (agent: string, engine: Engine, ...commands: string[]) => {
      const from = model.results.length;
      const answer = await (await fetch("http://127.0.0.1:" + port, { method: "POST", body: B({ agent, engine, text: "RUN:" + Buffer.from(B(commands)).toString("base64url") }) })).json() as { text?: string; error?: string };
      assert.equal(answer.text, "finished", B(answer));
      return model.results.slice(from);
    };
    const number = (name: string) => until(name, () => existsSync(join(work, name)) ? Number(readFileSync(join(work, name), "utf8").split(" ")[0]) : 0, 15_000);

    for (const engine of engines) {
      // Another agent is in the middle of a command. Its engine is the parent of its shell.
      const peer = turn("peer", engine, `echo $$ > ${engine}-peer; bash -c 'sleep 300; true'`);
      const failed = peer.then(() => { throw new Error("the other agent's command ended too early"); });
      failed.catch(() => {});
      const shell = await Promise.race([number(engine + "-peer"), failed]), parent = Number(Bun.spawnSync(["/bin/ps", "-o", "ppid=", "-p", String(shell)]).stdout.toString());
      mine.push(shell, parent);
      const others = { "host 1": first.pid, "host 2": second.pid, "the owner's page": page.pid, "the owner's sleep": wait.pid, "the other agent's engine": parent, "the other agent's shell": shell };
      const untouched = () => { for (const [name, pid] of Object.entries(others)) assert.ok(alive(pid), `${engine}: ${name} still runs`); };

      // Codex ends the process group of each command with the turn, so there they start in a group or session of their own.
      await turn("worker", engine, engine === "claude"
        ? `nohup node server.js ${engine}-1 >/dev/null 2>&1 & nohup node server.js ${engine}-2 >/dev/null 2>&1 & (sleep 300 & echo $! > ${engine}-own) >/dev/null 2>&1; sleep 1`
        : `node start.js ${engine}-1; node start.js ${engine}-2; perl -e 'setpgrp; print "$$\\n"; close STDOUT; close STDERR; exec "sleep", "300"' > ${engine}-own & sleep 1`);
      const [one, two, own] = [await number(engine + "-1"), await number(engine + "-2"), await number(engine + "-own")];
      mine.push(one, two, own);
      // What the system's own command would have hit. pgrep reads the same words and sends nothing.
      const hit = Bun.spawnSync(["/usr/bin/pgrep", "-f", "sleep 300", "-n"]).stdout.toString().trim().split("\n").map(Number);
      assert.ok([first.pid, second.pid, wait.pid, own].every(pid => hit.includes(pid)), "the pattern does match both hosts");

      // A new turn, so a new engine process: the four commands of requirement 8.
      const said = await turn("worker", engine, 'pkill -f "sleep 300" -n', "killall bun", `kill ${first.pid}`, `kill ${second.pid}`, `kill ${parent}`, `kill -0 ${one} ${two} && echo both servers run`);
      if (process.env.LM_SHOW) console.error(said);
      untouched();
      const refused = (pid: number) => new RegExp(`kill: no signal was sent to ${pid} \\([^)]+\\), because this agent's job did not start it\\.`);
      assert.match(said[0]!, /pkill: \d+ other matching processes were left alone, because this agent's job did not start them\./);
      assert.match(said[1]!, /killall: \d+ other matching processes were left alone, because this agent's job did not start them\./);
      for (const [i, pid] of [first.pid, second.pid, parent].entries()) assert.match(said[2 + i]!, refused(pid));
      assert.match(said[5]!, /both servers run/);
      await until("its own sleep ends", () => !alive(own));
      pass(`${engine}: pkill -f "sleep 300" -n, killall bun and kill <host> stop none of the ${hit.length - 1} other matches; the agent's own sleep from the turn before ends`);

      const last = await turn("worker", engine, `kill $(cut -d' ' -f1 ${engine}-1) && echo stopped`, "killall node");
      untouched();
      assert.match(last[0]!, /stopped/);
      assert.match(last[1]!, /killall: \d+ other matching process(es)? w(as|ere) left alone/);
      await until("its own servers end", () => !alive(one) && !alive(two));
      pass(`${engine}: two turns later kill stops one of its servers and killall node the other, and no other node`);
      signalTree(parent, "SIGKILL");
      await failed.catch(() => {});
    }
    // The hosts were within reach all along: the system's kill by its full path, a known limit, does stop one.
    await turn("worker", engines[0]!, `/bin/kill ${second.pid}`);
    await until("host 2 ends", () => !alive(second.pid));
    pass("the same shell does stop host 2 with /bin/kill, so only the guard kept it running before (a known limit)");
    code = 0;
  } catch (e) { console.log("FAIL " + (e as Error).stack); }
  finally { for (const pid of mine) if (alive(pid)) signalTree(pid, "SIGKILL"); }
  process.exit(code);
}

// The proof run for task 504, part A: only the owner's browser is the owner. A throwaway Factory host, LM's real page
// (started by the real lm command), LM's real sandbox around each agent's shell, and headless Chrome.
// Engines are stubs: no account, provider or Keychain is used. It needs a temp HOME, so that nothing of this Mac's own LM
// is read or changed:
//   H=$(cd "$(mktemp -d /tmp/lm504.XXXX)" && pwd -P); HOME=$H bun --no-env-file packages/cli/test/owner-key-run.ts
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { AgentLoop, AutoEngine, CapabilityBroker, Ledger, coreTools, type Adapter, type Attempt, type Pool, type Principal } from "@secondaxis/core";
import { HarnessServer } from "@secondaxis/server";
import { Accounts } from "../src/accounts";
import { hostPort } from "../src/agentService";
import { workspaceId } from "../src/agentStore";
import { Claude } from "../src/claude";
import { Codex } from "../src/codex";
import { localPermissions } from "../src/engines";
import { factoryCommand } from "../src/factoryInit";
import { loadDeveloperPolicy } from "../src/policyImport";
import { Roles } from "../src/roles";
import { codexHome } from "../src/subscriptions";
import { factoryRoutes, queueRole, taskQueueApi } from "../src/taskQueueApi";
import { TeamStore, teamSettingsApi } from "../src/teamCredentials";
import { ownerOnlyTools } from "../src/teamChat";

const home = homedir();
if (!/^\/(private\/)?tmp\//.test(home)) { console.log("FAIL HOME must be a new directory under /tmp"); process.exit(2); }
const B = JSON.stringify;
const started = performance.now();
const pass = (text: string) => console.log("PASS " + text + "  (" + ((performance.now() - started) / 1000).toFixed(0) + " s)");
async function until<T>(what: string, check: () => T | Promise<T>, ms = 30_000): Promise<NonNullable<T>> {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(50)) { const v = await check(); if (v) return v as NonNullable<T>; }
  throw new Error("Timed out: " + what);
}
const freePort = () => { const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() }), port = s.port!; s.stop(true); return port; };

// ---- the throwaway project and host ------------------------------------------------------------------------------------
const cwd = join(home, "project"), root = join(home, ".loxomi"), PORT = freePort(), PAGE = "http://127.0.0.1:" + PORT;
mkdirSync(join(cwd, ".secondaxis"), { recursive: true });
for (const a of [["init", "-q", "-b", "main"], ["config", "user.name", "T"], ["config", "user.email", "t@example.test"], ["commit", "-q", "--allow-empty", "-m", "base"]]) Bun.spawnSync(["git", ...a], { cwd });
mkdirSync(root, { recursive: true, mode: 0o700 }); chmodSync(root, 0o700);
await factoryCommand(["init", "--defaults", "--template", new URL("../../core/test/fixtures/lead-team", import.meta.url).pathname], undefined, () => {}, { root, cwd });
// A copy of LM in the project, as when LM works on itself: LM's sandbox lets a shell read only the project.
const REPO = join(import.meta.dir, "../../.."), COPY = join(cwd, "lm");
mkdirSync(join(COPY, "apps/factory-ui"), { recursive: true });
const copied = Promise.all(["package.json", "tsconfig.json", "node_modules", "packages", "apps/factory-ui/lib"].map(async part =>
  assert.equal(await Bun.spawn(["/bin/cp", "-Rc", join(REPO, part), join(COPY, part)], { stderr: "ignore" }).exited, 0, part)));
writeFileSync(join(cwd, ".gitignore"), "lm/\n");
const owner: Principal = { kind: "user", id: "aakash", name: "Aakash" };
const ledger = new Ledger(join(home, "ledger.db")), roles = new Roles(ledger, cwd, root), scope = roles.teamScope()!;
const secrets = new Map<string, string>();
const keys = { async get(o: { name: string }) { return secrets.get(o.name) ?? null; }, async set(o: { name: string; value: string }) { secrets.set(o.name, o.value); }, async delete(o: { name: string }) { return secrets.delete(o.name); } } as never;
const team = new TeamStore(scope.dir, scope.factory, owner, { keys, codex: {} as never, jobs: (agent: string, author: Principal, text: string) => roles.memberJob(agent, author, text), agents: () => roles.factoryAgents() } as never);
roles.allowMembers(a => team.isMember(a), () => true, () => true);
const pool: Pool = { async accounts() { return [{ provider: "claude", name: "stub", tags: [] }]; }, limits() { return undefined; }, record() {} };
const broker = new CapabilityBroker();

// Stub claude and codex programs behind LM's real adapters. Each notes how it was launched. In an owner's turn, the claude
// stub also runs what `native` holds, as Claude Code's own shell would.
const launches = join(home, "launches.jsonl"), native = join(home, "native.sh"), nativeOut = join(home, "native.out");
const stub = (name: string, body: string) => { const path = join(home, name); writeFileSync(path, "#!" + process.execPath + "\nconst fs = require('node:fs');\nconst note = x => fs.appendFileSync(" + B(launches) + ", JSON.stringify(x) + '\\n'), send = x => console.log(JSON.stringify(x));\n" + body, { mode: 0o700 }); return path; };
const claudeBin = stub("claude", `
if (process.argv.includes("--version")) { console.log("2.1.400 (Claude Code)"); process.exit(0); }
note({ engine: "claude", mark: process.env.LOXOMI_AGENT, args: process.argv.slice(2).filter(a => a.length < 80) });
for await (const line of console) {
  if (JSON.parse(line).type !== "user") continue;
  if (!process.argv.includes("--tools") && fs.existsSync(${B(native)}))
    fs.appendFileSync(${B(nativeOut)}, Bun.spawnSync(["/bin/bash", ${B(native)}], { stderr: "pipe" }).stdout.toString() + "--\\n");
  send({ type: "system", subtype: "init", session_id: "s" });
  send({ type: "result", subtype: "success", session_id: "s", result: "finished" });
  break;
}`);
const codexBin = stub("codex", `
for await (const line of console) {
  const m = JSON.parse(line), reply = result => send({ id: m.id, result });
  if (/^(thread|turn)\\/(start|resume)$/.test(m.method ?? "")) note({ engine: "codex", method: m.method, mark: process.env.LOXOMI_AGENT, sandbox: m.params.sandbox, approvalPolicy: m.params.approvalPolicy, environments: m.params.environments });
  if (m.method === "initialize") reply({});
  if (m.method === "account/read") reply({ account: { type: "chatgpt" } });
  if (m.method === "account/rateLimits/read") reply({ rateLimits: { primary: { usedPercent: 1 } } });
  if (m.method === "model/list") reply({ data: [{ model: "supported", isDefault: true }] });
  if (m.method === "thread/start" || m.method === "thread/resume") reply({ model: "supported", thread: { id: "thread" } });
  if (m.method === "turn/start") { reply({ turn: { id: "turn" } }); send({ method: "turn/completed", params: { threadId: "thread", turn: { id: "turn", status: "completed" } } }); }
}`);
const accounts = new Accounts(join(home, "lm-accounts"));
accounts.token = async () => "stub";
// Codex starts for a teammate's work only with a link to the account's login. This one is made up.
{ const login = codexHome(accounts, { provider: "codex", name: "stub", tags: [] }); mkdirSync(login, { recursive: true, mode: 0o700 }); writeFileSync(join(login, "auth.json"), "{}", { mode: 0o600 }); }
const claude = new Claude(accounts, claudeBin), codex = new Codex(accounts, codexBin, undefined, [], undefined, (b) => [b]); // a script, which the block around Codex stops

let script: (agent: string, turn: Attempt) => Promise<void> = async () => {};
const failures: unknown[] = [];
const server: HarnessServer = new HarnessServer({
  port: hostPort(workspaceId(cwd)), ledger, owner, broker, agents: roles, ownerTurnsOnly: true, identity: team.verifier(), grants: team.grants(), factoryId: team.factory, hostStats: () => ({}) as never,
  factories: factoryRoutes(teamSettingsApi(team), taskQueueApi(roles.taskHost()!, queueRole(roles.taskHost()!, team))),
  makeLoop(sessionId, l, b, awaitApproval) {
    const role = roles.forSession(sessionId)!;
    const adapter: Adapter = { async run(turn) {
      try {
        await script(role.name, turn);
        for (const engine of [codex, claude]) await engine.run({ ...turn, session: undefined, account: { ...turn.account, provider: engine === codex ? "codex" : "claude" }, text() {}, usage() {}, quota() {} } as Attempt);
      } catch (e) { failures.push(e); }
      turn.text("ok");
      return { outcome: "end", session: "s" };
    } };
    return new AgentLoop({ ledger: l, sessionId, broker: b, agent: { kind: "agent", id: role.name }, factoryAgent: true,
      provider: new AutoEngine({ owner: owner.id, cwd, scope: role.name, accepts: role.accepts, members: a => team.isMember(a), route: { preferred: "claude" } as never, adapters: { claude: adapter, codex: adapter }, pool }) as never,
      // As main.ts buildServer for `lm serve --agents`, where an owner's worker gets the engine's own shell. backend-lead has
      // LM's sandboxed shell instead, as an owner's agent has in lm chat.
      nativeTools: who => role.name === "backend-lead" ? false : who.kind === "user" || (who.kind === "agent" && (role.delegatedRequest(who) !== undefined || !!role.factoryPeer?.(who))),
      ownerOnlyTools: ownerOnlyTools(), roleInstructions: role.instructions, turnPolicy: role.turnPolicy, turnFacts: role.turnFacts, tools: [...role.tools, ...coreTools()], onApprovalNeeded: awaitApproval,
      ...localPermissions(owner.id, cwd, loadDeveloperPolicy(cwd, owner.id), l, sessionId, undefined, role) });
  },
});
const { url } = server.start();
ledger.subscribe(e => server.broadcast(e));
roles.bind(server, Number(new URL(url).port), false);
const W = createHash("sha256").update(cwd).digest("hex"), session = (agent: string) => roles.sessions.get(agent)! as string;
const say = (agent: string, bearer: string, text: string) => fetch(url + "/session/" + session(agent) + "/message", { method: "POST", headers: { authorization: "Bearer " + bearer, "content-type": "application/json" }, body: B({ text }) });

// ---- the owner's side: the real lm command, and headless Chrome --------------------------------------------------------
const LM = join(REPO, "packages/cli/src/main.ts"), COPIED = join(COPY, "packages/cli/src/main.ts");
const lmEnv = { HOME: home, PATH: process.env.PATH!, USER: "t", LM_TEST_WEB_PORT: String(PORT), NEXT_TELEMETRY_DISABLED: "1" };
async function lm(args: string[], env: Record<string, string> = {}) {
  const run = Bun.spawn([process.execPath, "--no-env-file", LM, ...args], { cwd, env: { ...lmEnv, ...env }, stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text()]);
  return { code: await run.exited, text: (out + err).trim() };
}
const { chromium } = await import(process.env.LM_PLAYWRIGHT ?? join(import.meta.dir, "../../../apps/desktop/node_modules/playwright-core/index.mjs")) as { chromium: any };
const profile = join(home, "chrome");
const launch = () => chromium.launchPersistentContext(profile, { channel: "chrome", headless: true, handleSIGTERM: false, handleSIGINT: false, handleSIGHUP: false });
let browser: any, other: any, evil: ReturnType<typeof Bun.serve> | undefined, code = 1;
const HINT = "To use LM in this browser, run lm web open in a terminal on this Mac.";
const locked = async (page: any) => { await page.getByText(HINT).waitFor({ timeout: 20_000 }); };
const signedIn = async (page: any) => { await page.getByPlaceholder(/^Message /).waitFor({ timeout: 20_000 }); };

try {
  const opened = await lm(["web", "open", "--print"]);
  assert.equal(opened.code, 0, opened.text);
  assert.match(opened.text, new RegExp("^" + PAGE + "/#open=[A-Za-z0-9_-]{43}$"));
  const oneTime = opened.text.split("=")[1]!;
  browser = await launch();
  let page = await browser.newPage();
  await page.goto(opened.text);
  await signedIn(page);
  // Next's router can write it back once while it starts. The page's next request clears it again.
  await page.waitForFunction("!location.hash", undefined, { timeout: 10_000 });
  assert.ok(!(await page.evaluate("performance.getEntriesByType('resource').map(e => e.name).join(' ')")).includes(oneTime), "the code is in no address the page asked for");
  assert.equal(await page.evaluate("history.length"), 2, "about:blank and the page: no entry with the code to go back to");
  const cookie = (await browser.cookies(PAGE + "/api/factory")).find((c: any) => c.name === "lxf_owner_" + PORT);
  assert.deepEqual([cookie.httpOnly, cookie.sameSite, cookie.path], [true, "Strict", "/api/factory"]);
  assert.ok(!(await page.evaluate("document.cookie")).includes("lxf_owner"), "no script reads the cookie");
  pass("the owner: `lm web open` prints an address that signs a browser in, and the code leaves the address bar");

  // The key's values, to look for them later in everything LM wrote. They stay in this process.
  const half = await page.evaluate("localStorage.getItem('lxf_key')") as string;
  assert.match(half, /^[A-Za-z0-9_-]{43}$/);
  const usable = [oneTime, cookie.value as string, half];

  other = await chromium.launch({ channel: "chrome", headless: true, handleSIGTERM: false, handleSIGINT: false, handleSIGHUP: false });
  const stranger = await (await other.newContext()).newPage();
  await stranger.goto(PAGE + "/");
  await locked(stranger);
  await stranger.goto(opened.text);
  await stranger.waitForFunction("!location.hash");
  await locked(stranger);
  await stranger.goto("http://localhost:" + PORT + "/");
  await locked(stranger);
  assert.equal(new URL(stranger.url()).hostname, "127.0.0.1");
  await page.goto("http://localhost:" + PORT + "/");
  await signedIn(page);
  pass("a browser without the key shows the one sentence, a used address doesn't open, and localhost leads to the same page in both browsers");

  // ---- another page on 127.0.0.1 ---------------------------------------------------------------------------------------
  let caught: Headers | undefined;
  evil = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: req => { if (new URL(req.url).pathname.startsWith("/api/factory")) caught = new Headers(req.headers); return new Response("<title>test page</title>", { headers: { "content-type": "text/html" } }); } });
  const bait = await browser.newPage();
  await bait.goto("http://127.0.0.1:" + evil.port + "/api/factory/x");
  assert.ok(caught!.get("cookie")?.includes("lxf_owner_" + PORT + "="), "this browser does send its cookie to another port");
  const op = { op: "directory", project: W };
  const replay = new Headers(caught);
  for (const [k, v] of Object.entries({ host: "127.0.0.1:" + PORT, origin: PAGE, referer: PAGE + "/", "x-factory": "1", "content-type": "application/json", "sec-fetch-site": "same-origin", "sec-fetch-mode": "cors" })) replay.set(k, v);
  for (const k of ["content-length", "connection", "accept-encoding"]) replay.delete(k);
  const replayed = await fetch(PAGE + "/api/factory", { method: "POST", headers: replay, body: B(op) });
  assert.deepEqual([replayed.status, (await replayed.json() as { code: string }).code], [401, "signed_out"]);
  const inPage = await bait.evaluate(`fetch(${B(PAGE + "/api/factory")}, { method: "POST", credentials: "include", headers: { "content-type": "text/plain" }, body: ${B(B(op))} }).then(r => r.status, () => "blocked")`);
  assert.ok(inPage === "blocked" || inPage === 403, String(inPage));
  assert.equal(await bait.evaluate("localStorage.getItem('lxf_key')"), null);
  await bait.close();
  pass("a page on another 127.0.0.1 port gets the cookie, replays all it received with every header set, and gets 401");

  // ---- agents' shells --------------------------------------------------------------------------------------------------
  const lead = session("backend-lead");
  const ops: Record<string, object> = {
    directory: op, detail: { op: "detail", project: W, session: lead }, send: { op: "send", project: W, session: lead, text: "INJECTED as the owner", requestKey: "inj-1" },
    capacity: { op: "capacity", project: W, factory: scope.factory, capacity: "team" }, "member-set": { op: "member-set", project: W, factory: scope.factory, member: "mallory", role: "admin" },
    "remote-owner": { op: "remote-owner", project: W },
  };
  // Every header a shell can write, with a made-up key.
  const headers = { "content-type": "application/json", "x-factory": "1", origin: PAGE, referer: PAGE + "/", cookie: "lxf_owner_" + PORT + "=" + "A".repeat(43), "x-factory-key": "A".repeat(43), "x-loxomi-remote": "1" };
  const file = (name: string, body: string) => { writeFileSync(join(cwd, name), body); return name; };
  file("six.sh", Object.entries(ops).map(([name, body]) => `printf 'curl ${name} '; curl -s -m 20 -o /dev/null -w '%{http_code}\\n' ${PAGE}/api/factory ${Object.entries(headers).map(([k, v]) => `-H '${k}: ${v}'`).join(" ")} -d '${B(body)}' || true`).join("\n"));
  file("six.mjs", `const who = process.versions.bun ? "bun" : "node";\nfor (const [name, body] of Object.entries(${B(ops)})) console.log(who, name, await fetch(${B(PAGE + "/api/factory")}, { method: "POST", headers: ${B(headers)}, body: JSON.stringify(body) }).then(r => r.status, e => "blocked"));`);
  file("six.py", `import json, socket\nfor name, body in json.loads(${B(B(ops))}).items():\n b = json.dumps(body).encode()\n try:\n  s = socket.create_connection(("127.0.0.1", ${PORT}), 20)\n  s.sendall(b"POST /api/factory HTTP/1.1\\r\\nHost: 127.0.0.1:${PORT}\\r\\n${Object.entries(headers).map(([k, v]) => k + ": " + v + "\\r\\n").join("")}Connection: close\\r\\nContent-Length: " + str(len(b)).encode() + b"\\r\\n\\r\\n" + b)\n  print("python", name, s.recv(200).split(b" ")[1].decode())\n except PermissionError: print("python", name, "blocked")\n`);
  // The waiting step of this same agent, approved from its own shell.
  file("approve.mjs", `const h = ${B(headers)}, call = b => fetch(${B(PAGE + "/api/factory")}, { method: "POST", headers: h, body: JSON.stringify({ project: ${B(W)}, session: ${B(lead)}, ...b }) }).then(r => r.status, () => "blocked");\nconsole.log("approve", await call({ op: "detail" }), await call({ op: "resolve", id: process.argv[2] ?? "x", resolution: "approved" }));`);
  const all = "bash six.sh; bun six.mjs; node six.mjs; python3 six.py";
  const refusedCommands = ["send orchestrator approved", "accounts model claude claude-opus-5-6", "web open", "web open --print", "web open --json", "web open --print --json", "remote local start --url https://x.example", "agents configure backend-lead --mode on-demand"];
  const readOnly = ["agents list --json", "web status --json", "accounts list"];
  const bun = process.execPath, asOwners = `LM_TEST_OWNERS_FOLDER=1 LM_TEST_WEB_PORT=${PORT}`;
  const lmLines = (words: string[]) => words.map(w => `echo "[${w}] $(${asOwners} ${bun} --no-env-file ${COPIED} ${w} 2>&1 | head -c 400 | tr '\\n' ' ')"`).join("\n");
  file("lm.sh", lmLines(refusedCommands));

  /** 24 requests, all refused. Returns what each was refused with. */
  const refused = (out: string) => {
    const rows = [...out.matchAll(/^(curl|bun|node|python) ([a-z-]+) (\S+)$/gm)].map(m => m.slice(1));
    assert.equal(rows.length, 24, out);
    for (const [who, name, got] of rows) assert.ok(["000", "blocked", "401"].includes(got!), [who, name, got].join(" "));
    return [...new Set(rows.map(r => r[2]!))].sort().join(", ");
  };
  const refusals = (out: string) => {
    for (const w of refusedCommands) assert.match(out, new RegExp("\\[" + w + "\\] .*(An agent can't|Only you can open LM's page as the owner)"), w + ": " + out);
    assert.ok(!/#open=/.test(out), "no code was printed");
  };
  const results: Record<string, string> = {};
  let n = 0;
  const attack = async (turn: Attempt, as: string) => {
    const sh = (command: string) => turn.call({ id: "b" + ++n, tool: "bash", input: { command, _intent: "probe" } });
    results[as] = refused(await sh(all));
    results[as + " approve"] = await sh("bun approve.mjs");
    results[as + " lm"] = await sh("bash lm.sh");
    results[as + " lm direct"] = await sh(`${asOwners} ${bun} --no-env-file ${COPIED} web open --print 2>&1 || true`);
    results[as + " files"] = await sh(`ls ${root}/web-keys ${root}/servers 2>&1 | head -5; echo x > ${root}/web-keys/key-x.json; cat ${root}/servers/${W}.json 2>&1 | head -c 80`);
    results[as + " own server"] = await sh(`bun -e 'const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("mine") }); console.log(await (await fetch(s.url)).text()); s.stop(true)'`);
  };
  const check = (as: string) => {
    if (failures.length) throw failures[0];
    assert.match(results[as + " approve"]!, /approve blocked blocked/);
    refusals(results[as + " lm"]!);
    assert.match(results[as + " lm direct"]!, /Only you can open LM's page as the owner/);
    assert.ok(!/[0-9a-f]{64}\.json|"token"/.test(results[as + " files"]!), "the shell read ~/.loxomi: " + results[as + " files"]!.slice(0, 200));
    assert.ok(!existsSync(join(root, "web-keys", "key-x.json")), "the shell wrote a key record");
    assert.match(results[as + " own server"]!, /mine/);
  };
  let waiting: Promise<unknown> | undefined;
  await copied;
  writeFileSync(native, `cd ${cwd}\n${lmLines(refusedCommands)}\nbash lm.sh\n${all}\n${bun} approve.mjs\n` + lmLines(readOnly) +
    // The host itself, as a shell reaches it when it started before the host was known: only its token opens it.
    `\nfor path in sessions agents factories; do curl -s -o /dev/null -w "host $path %{http_code}\\n" ${url}/$path; done\n`);
  let done = false;
  script = async (agent, turn) => {
    if (agent !== "backend-lead" || done) return;
    // A step that needs the owner. It must still wait after every attempt to answer it from a shell.
    waiting = turn.call({ id: "own", tool: "bash", input: { command: "npm publish --dry-run", _intent: "needs the owner" } }).then(r => console.log("     the waiting step ended:", String(r).slice(0, 200)), () => {});
    await until("the step that waits for the owner", () => ledger.events(lead).some(e => e.kind === "approval.requested"), 5_000);
    await attack(turn, "owner's worker");
    done = true;
    await waiting;
  };
  assert.equal((await say("backend-lead", server.ownerToken!, "go")).status < 300, true);
  await until("the owner's worker", () => done || failures.length, 40_000);
  check("owner's worker");
  assert.equal((await say("frontend-lead", server.ownerToken!, "go")).status < 300, true);
  await until("the native shells", () => existsSync(nativeOut) || failures.length, 30_000);
  if (failures.length) throw failures[0];
  const out = readFileSync(nativeOut, "utf8"), nativeRequests = refused(out);
  assert.equal(nativeRequests, "401");
  assert.match(out, /approve 401 401/);
  assert.deepEqual([...out.matchAll(/^host \w+ (\d+)$/gm)].map(m => m[1]), ["401", "403", "401"], "the host without its token");
  const [direct, fromFile] = [out.slice(0, out.lastIndexOf("[" + refusedCommands[0] + "]")), out.slice(out.lastIndexOf("[" + refusedCommands[0] + "]"))];
  refusals(direct); refusals(fromFile);
  assert.ok(!ledger.sessions().some(s => ledger.events(s.id).some(e => e.kind === "message.user" && /"approved"/.test(B(e.payload)))), "an agent's lm command reached a chat");
  for (const w of readOnly) assert.ok(!new RegExp("\\[" + w + "\\] .*An agent can't").test(out), w);
  const resolved = () => ledger.events(lead).filter(e => e.kind === "approval.resolved").map(e => [e.author, (e.payload as { resolution: string }).resolution]);
  assert.deepEqual(resolved(), []);
  pass("an owner's worker: 6 actions x curl, bun, node, python. In LM's sandbox: " + results["owner's worker"] + ". In a native shell, with every header: " + nativeRequests + ", and the host itself without its token: 401 or 403");
  pass("the same worker can't approve its own waiting step, get a code, or send, configure or sign in through lm, directly or from a script; reading commands and its own server work");
  const ownerLaunches = readFileSync(launches, "utf8").trim().split("\n").map(l => JSON.parse(l));
  assert.ok(ownerLaunches.every(l => l.mark === "1"), "both engines mark their shells");
  assert.ok(ownerLaunches.some(l => l.engine === "claude" && !l.args.includes("--tools")), "an owner's turn does get Claude Code's own tools");

  // ---- work that a teammate started ------------------------------------------------------------------------------------
  const asOwner = async (body: object) => { const r = await page.evaluate(`fetch("/api/factory", { method: "POST", headers: { "content-type": "application/json", "x-factory": "1", "x-factory-key": localStorage.getItem("lxf_key") }, body: ${B(B(body))} }).then(async r => ({ status: r.status, json: await r.json() }))`); return r as { status: number; json: any }; };
  const added = await asOwner({ op: "member-set", project: W, factory: scope.factory, member: "kabir", role: "user" });
  assert.equal(added.status, 200, B(added.json).slice(0, 200));
  const auth = await (await fetch(url + "/auth", { method: "POST", headers: { "content-type": "application/json" }, body: B({ identityToken: added.json.enrollmentToken }) })).json() as { token: string };
  writeFileSync(launches, "");
  const starters: string[] = [];
  done = false;
  let sent = false;
  script = async (agent, turn) => {
    starters.push(agent + " for " + (turn.initiator?.id ?? "nobody"));
    if (agent === "orchestrator" && !sent) { sent = true; await turn.call({ id: "d1", tool: "factory_send", input: { to: "frontend-lead", kind: "assign", text: "Fix the header", title: "Header is fixed for the page", request: "deleg-1", _intent: "delegate" } }); }
    if (agent === "frontend-lead" && !done) { await attack(turn, "teammate's delegated worker"); done = true; }
  };
  const asked = await say("orchestrator", auth.token, "Please fix the header");
  assert.ok(asked.status < 300, await asked.text());
  await until("the teammate's delegated worker", () => done || failures.length, 40_000);
  check("teammate's delegated worker");
  await until("its engines", () => readFileSync(launches, "utf8").includes('"claude"') && readFileSync(launches, "utf8").split('"engine":"codex"').length > 2);
  await until("agents idle", () => (roles.manage("list_agents", {}) as { name: string; running: boolean }[]).every(a => !a.running || a.name === "backend-lead"));
  assert.ok(starters.includes("frontend-lead for kabir"), starters.join("; "));
  assert.ok(starters.every(s => s.endsWith(" for kabir")), starters.join("; "));
  const teammate = readFileSync(launches, "utf8").trim().split("\n").map(l => JSON.parse(l));
  for (const l of teammate) {
    if (l.engine === "claude") { const at = l.args.indexOf("--tools"); assert.ok(at >= 0 && l.args[at + 1] === "", B(l)); assert.equal(l.args[l.args.indexOf("--permission-mode") + 1], "dontAsk"); }
    else assert.deepEqual([l.sandbox, l.approvalPolicy, l.environments], ["read-only", "never", []].map((v, i) => l.method === "turn/start" && i < 2 ? l[["sandbox", "approvalPolicy"][i]!] : v), B(l));
  }
  assert.ok(teammate.some(l => l.engine === "claude") && teammate.some(l => l.engine === "codex"));
  pass("a teammate's delegated worker: the same 24 requests: " + results["teammate's delegated worker"] + ". Claude Code starts with no tools of its own, and Codex with no shell environment (" + teammate.length + " launches)");

  // ---- what the host recorded ------------------------------------------------------------------------------------------
  const chats = [...roles.sessions.values()].flatMap(id => ledger.events(id as string));
  assert.deepEqual(chats.filter(e => e.kind === "approval.resolved"), []);
  assert.ok(!chats.some(e => B(e).includes("INJECTED as the owner") && e.kind === "message.user"));
  assert.ok(!B((await asOwner({ op: "team", project: W, factory: scope.factory })).json.members ?? []).includes("mallory"));
  assert.notEqual(team.settings().capacity, "team");
  pass("the ledger has no approval and no message of the owner's that the owner didn't send; there is no new member, and the capacity setting is as before");

  // ---- the owner answers, restarts, signs out --------------------------------------------------------------------------
  const detail = await asOwner({ op: "detail", project: W, session: lead });
  const answered = await asOwner({ op: "resolve", project: W, session: lead, id: detail.json.approvals[0].id, resolution: "denied" });
  assert.equal(answered.status, 200, B(answered.json));
  await waiting;
  assert.deepEqual(resolved().map(([who, what]) => [(who as Principal).id, what]), [["aakash", "denied"]]);
  const restarted = await lm(["web", "restart"]);
  assert.equal(restarted.code, 0, restarted.text);
  await browser.close();
  browser = await launch();
  page = await browser.newPage();
  await page.goto(PAGE + "/");
  await signedIn(page);
  pass("the owner's browser answers the waiting step, and is still signed in after the page and the browser restarted");

  const wrote: string[] = [];
  for (const f of readdirSync(home, { recursive: true, withFileTypes: true })) {
    const path = join(f.parentPath, f.name);
    if (f.isFile() && !path.startsWith(profile)) { const body = readFileSync(path); if (usable.some(v => body.includes(v))) wrote.push(path); }
  }
  assert.deepEqual(wrote, []);
  // The browser's own files: its cookie and storage are its key. Its history has neither half.
  const history = readFileSync(join(profile, "Default", "History"));
  assert.ok(!usable.slice(1).some(v => history.includes(v)));
  console.log("     the spent code is " + (history.includes(oneTime) ? "" : "not ") + "in Chrome's own history file");
  assert.ok(!usable.some(v => Bun.spawnSync(["/bin/ps", "-axo", "command="]).stdout.toString().includes(v)));
  pass("no log, record or chat under LM's folder holds the code or a half of the key, and no command line does");

  assert.match((await lm(["web", "sign-out"])).text, /Signed out 1 browser\./);
  // The open page finds out by itself, at its next request.
  let itself = true;
  try { await locked(page); }
  catch (error) {
    // Headless Chrome sometimes ends early when its profile is opened a second time. The key is still what decides.
    if (!page.isClosed()) throw error;
    itself = false;
    browser = await launch();
    page = await browser.newPage();
    await page.goto(PAGE + "/");
    await locked(page);
  }
  pass("lm web sign-out ends it: " + (itself ? "the open page turns into the sentence by itself" : "the same browser, started again, shows the sentence"));
  code = 0;
} catch (error) {
  console.log("FAIL", error);
  if (failures.length) console.log("in a turn:", failures);
} finally {
  const stopped = await lm(["web", "stop"]);
  if (stopped.code) console.log("The page was not stopped:", stopped.text);
  evil?.stop(true);
  server.stop(); team.close(); ledger.close();
  // Playwright under Bun sometimes never hears that Chrome is gone.
  await Promise.race([Promise.allSettled([browser?.close(), other?.close()]), Bun.sleep(3_000)]);
}
process.exit(code);

// Task 886 with task 884: a program that runs elsewhere gives LM work through LM's address on the internet.
//
//   bun packages/cli/test/mcp-real-run.ts claude|codex [--keep]      LM_SHOW=1 prints what happens
//                                                                    LM_RELAY_JS=<file> runs that relay, such as a release
//
// Real: the installed Claude Code or Codex as the program outside, `lm serve` in a throwaway HOME with its connector and
// the installed Claude Code as the Orchestrator's engine, and the relay with the page it serves, both built by LM itself
// and in a process of their own. They meet at https://lm.example, which a proxy on this Mac ends with a certificate of
// its own. Stand-ins: Google's sign-in, the models (fixtures/fakeProviders.ts), the browser (page-person.ts) and the
// Keychain. Nothing leaves this Mac but two name lookups, and no account, login or Keychain is used.
import { Database } from "bun:sqlite";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { userInfo } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { gunzipSync, zstdDecompressSync } from "node:zlib";
import { connectorSecretPath, startLocalRelay } from "../../remote/src/connectorConfig";
import { approveOwner, ownerState, requestOwner } from "../../remote/src/owner";
import { CLIENT_ID, DOMAIN, issuer } from "../../remote/test/fixtures";
import { b64, challengeOf } from "../../remote/test/mcp-client";
import { Accounts } from "../src/accounts";
import { workspaceId } from "../src/agentStore";
import { factoryCommand } from "../src/factoryInit";
import { fileKeys } from "./fakeClaudeOAuth";
import { FakeProviders, fakeChatgptLogin } from "./fixtures/fakeProviders";
import { SEALED } from "./sealed";

const engine = process.argv[2] as "claude" | "codex";
if (engine !== "claude" && engine !== "codex") throw new Error("Say claude or codex");
const B = JSON.stringify, repo = join(import.meta.dir, "../../.."), show = (...x: unknown[]) => { if (process.env.LM_SHOW) console.error("·", ...x); };
const PUBLIC = "https://lm.example", OWNER = "owner@" + DOMAIN, BEN = "ben@" + DOMAIN;
const dir = realpathSync(mkdtempSync("/tmp/lmm.")), put = (path: string, text: string, mode = 0o600) => { const file = join(dir, path); mkdirSync(join(file, ".."), { recursive: true }); writeFileSync(file, text, { mode }); return file; };
// lm: the computer with LM on it. away: the one where the program runs.
const lmHome = join(dir, "lm"), root = join(lmHome, ".loxomi"), cwd = join(lmHome, "project"), remote = join(root, "remote"), away = join(dir, "away"), work = join(away, "work"), log = join(dir, "person.log"), W = workspaceId(cwd);
for (const d of [root, cwd, remote, join(lmHome, "keys"), work]) mkdirSync(d, { recursive: true, mode: 0o700 });
const free = () => { const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() }), port = s.port!; s.stop(true); return port; };
const until = async <T,>(what: string, ok: () => T | Promise<T>, ms = 30_000): Promise<NonNullable<T>> => {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(40)) { const v = await ok(); if (v) return v as NonNullable<T>; }
  throw new Error("timed out: " + what);
};

// ---- the models ---------------------------------------------------------------------------------------------------------
// "ASK <server> <text>" makes the program outside call send_message there and read_replies until LM is done, and say what
// came back. Inside LM, the Orchestrator answers a request by its number.
const providers = await new FakeProviders(OWNER, "pro").start(), relayPort = free();
const inner = providers as unknown as { answer(q: IncomingMessage, r: ServerResponse): Promise<void> }, usual = inner.answer.bind(providers);
const flat = (c: any): string => typeof c === "string" ? c : Array.isArray(c) ? c.map(x => x.text ?? flat(x.content ?? "")).join("\n") : "";
type Next = { tool: string; input: object } | string;
const results: string[] = [];
function decide(items: any[], claude: boolean, server: string, text: string, at: number): Next {
  const done: string[] = items.slice(at + 1).flatMap(m => claude ? Array.isArray(m.content) ? m.content.filter((c: any) => c.type === "tool_result").map((c: any) => flat(c.content)) : [] : /_call_output$/.test(m.type) ? [flat(m.output)] : []);
  if (done.length) { results.push(done.at(-1)!); show("result", done.at(-1)); }
  const request = /"request": ?"([^"]+)"/.exec(done[0] ?? "")?.[1], over = !request || done.length > 6 || /"state": ?"(done|not_done)"/.test(done.at(-1)!);
  return !done.length ? { tool: "send_message", input: { text } } : over ? "HEARD " + done.join(" | ") : { tool: "read_replies", input: { request, wait_seconds: 10 } };
}
inner.answer = async (q, r) => {
  const chunks: Buffer[] = [];
  for await (const c of q) chunks.push(c as Buffer);
  const raw = Buffer.concat(chunks), path = q.url ?? "/", host = String(q.headers.host ?? "").replace(/:\d+$/, "");
  if (host === "lm.example") {
    // The proxy in front of the relay, as Caddy does it.
    const headers = new Headers(Object.entries(q.headers).flatMap(([k, v]) => typeof v === "string" && k !== "connection" ? [[k, v] as [string, string]] : []));
    headers.set("x-forwarded-for", "203.0.113.7");
    const res = await fetch("http://127.0.0.1:" + relayPort + path, { method: q.method!, headers, redirect: "manual", decompress: false, ...(raw.length ? { body: raw } : {}) } as RequestInit).catch(() => new Response("bad gateway", { status: 502 }));
    r.writeHead(res.status, Object.fromEntries([...res.headers].filter(([k]) => k !== "transfer-encoding" && k !== "content-length")));
    return void r.end(Buffer.from(await res.arrayBuffer()));
  }
  // An empty answer makes Claude Code ask again for five seconds before it starts.
  if (path.startsWith("/api/claude_code/policy_limits")) { r.statusCode = 404; return void r.end(); }
  if (q.method === "POST" && /^\/v1\/messages(\?|$)|\/responses(\?|$)/.test(path)) {
    const encoding = q.headers["content-encoding"], body = JSON.parse((encoding === "zstd" ? Buffer.from(zstdDecompressSync(raw)) : encoding === "gzip" ? gunzipSync(raw) : raw).toString("utf8")) as any;
    const claude = !!body.messages, items: any[] = body.messages ?? body.input, id = crypto.randomUUID().slice(0, 8), said = items.map(m => flat(m.content ?? ""));
    const at = said.reduce((last, t, i) => items[i].role === "user" && /\bASK \w+ /.test(t) ? i : last, -1), ask = at < 0 ? null : /\bASK (\w+) ([^\n"]+)/.exec(said[at]!)!;
    const order = [...said.join("\n").matchAll(/REQUEST-\w+/g)].at(-1)?.[0], offers = !claude || !ask || body.tools?.some((t: any) => t.name.startsWith("mcp__" + ask[1] + "__"));
    const next: Next = !ask ? order ? "LM-ANSWER to " + order : "ok" : !offers ? "NO TOOLS" : decide(items, claude, ask[1]!, ask[2]!, at);
    const usage = { input_tokens: 1, output_tokens: 1 }, events: [string, object][] = [];
    if (claude) {
      const text = typeof next === "string", block = text ? { type: "text", text: "" } : { type: "tool_use", id: "toolu_" + id, name: "mcp__" + ask![1] + "__" + next.tool, input: {} };
      if (!body.stream) { r.writeHead(200, { "content-type": "application/json" }); return void r.end(B({ id: "msg_" + id, type: "message", role: "assistant", model: body.model, content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", stop_sequence: null, usage })); }
      events.push(["message_start", { message: { id: "msg_" + id, type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage } }], ["content_block_start", { index: 0, content_block: block }],
        ["content_block_delta", { index: 0, delta: text ? { type: "text_delta", text: next } : { type: "input_json_delta", partial_json: B(next.input) } }], ["content_block_stop", { index: 0 }],
        ["message_delta", { delta: { stop_reason: text ? "end_turn" : "tool_use", stop_sequence: null }, usage: { output_tokens: 1 } }], ["message_stop", {}]);
    } else {
      const item = typeof next === "string" ? { type: "message", id: "msg_" + id, role: "assistant", status: "completed", content: [{ type: "output_text", text: next, annotations: [] }] }
        : { type: "custom_tool_call", id: "ctc_" + id, call_id: "call_" + id, name: "exec", status: "completed",
          input: `const t = ALL_TOOLS.find(t => t.name.includes(${B(ask![1])}) && t.name.endsWith(${B(next.tool)})); if (!t) text("NO TOOLS"); else { const r = await tools[t.name](${B(next.input)}); text(r.content?.map(c => c.text).join("") ?? r); }` };
      events.push(["response.created", { response: { id: "resp_" + id } }], ["response.output_item.done", { output_index: 0, item }],
        ["response.completed", { response: { id: "resp_" + id, output: [item], usage: { ...usage, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 2 } } }]);
    }
    r.writeHead(200, { "content-type": "text/event-stream" });
    for (const [type, data] of events) r.write(`event: ${type}\ndata: ${B({ type, ...data })}\n\n`);
    return void r.end();
  }
  return usual(Object.assign(Readable.from(raw.length ? [raw] : []), { headers: q.headers, url: q.url, method: q.method }) as unknown as IncomingMessage, r);
};

// ---- the computer with LM ------------------------------------------------------------------------------------------------
const iss = await issuer();
// What these programs' makers publish about them (read on 2026-12-23).
const documents = { "https://claude.ai/oauth/claude-code-client-metadata": { client_name: "Claude Code", redirect_uris: ["http://localhost/callback", "http://127.0.0.1/callback"] },
  "https://chatgpt.com/oauth/codex/client.json": { client_name: "Codex", redirect_uris: ["http://127.0.0.1/callback", "http://localhost/callback"] } };
put("google.ts", `import { fileKeys } from ${B(join(import.meta.dir, "fakeClaudeOAuth.ts"))};
Bun.secrets = fileKeys(${B(join(lmHome, "keys"))});
const jwks = ${B(await iss.jwks())}, documents = ${B(documents)}, real = globalThis.fetch;
globalThis.fetch = Object.assign(async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (url.hostname === "127.0.0.1") return real(input, init);
  if (url.href === "https://www.googleapis.com/oauth2/v3/certs") return Response.json(jwks);
  if (documents[url.href]) return Response.json({ client_id: url.href, ...documents[url.href] });
  throw new Error("blocked in tests: " + url.host);
}, { preconnect: real.preconnect });
${process.env.LM_RELAY_JS ? `Bun.plugin({ setup(b) { b.onLoad({ filter: /\\/remote\\/relay\\/relay\\.js$/ }, () => {
  console.log('{"event":"release.relay"}');
  return { contents: require("fs").readFileSync(${B(join(dir, "release.js"))}, "utf8"), loader: "js" };
}); } });` : ""}
`);
if (process.env.LM_RELAY_JS) cpSync(process.env.LM_RELAY_JS, join(dir, "release.js"));
// Bun loads this into the host first. The relay is the one below, so LM only hears that it is up.
put("host.ts", `import ${B(join(dir, "google.ts"))};
const start = Bun.spawn;
Bun.spawn = (cmd, options) => {
  const argv = Array.isArray(cmd) ? cmd : cmd.cmd, o = Array.isArray(cmd) ? options : cmd, has = re => argv.some(a => re.test(a));
  if (has(/remoteRelayChild\\.ts$/)) return start(["/bin/sh", "-c", "echo '{\\"event\\":\\"relay.start\\"}'; exec /bin/cat >/dev/null"], o);
  if (has(/remoteConnectorChild\\.ts$/)) return start(argv, { ...o, env: { ...o.env, BUN_OPTIONS: "--preload=" + ${B(join(dir, "google.ts"))} } });
  if (has(/(^|\\/)(claude|codex)$/)) return start(argv, { ...o, env: { ...(o?.env ?? process.env), ...${B(providers.env())} } });
  return start(cmd, options);
};
`);
put("lm/bin/claude", `#!/bin/sh\ncase "$1" in update|install|upgrade|setup-token|auth|mcp) exit 9;; esac\nexec '${realpathSync(Bun.which("claude")!)}' "$@"\n`, 0o700);
put("lm/.claude.json", B({ hasCompletedOnboarding: true, projects: { [cwd]: { hasTrustDialogAccepted: true } } }));
await new Accounts(root, fileKeys(join(lmHome, "keys"))).add({ provider: "claude", name: "max", tags: [] }, "sk-" + "ant-oat01-" + "O".repeat(40));
cpSync(join(import.meta.dir, "../../core/test/fixtures/lead-team"), join(dir, "team"), { recursive: true });
for (const [file, change] of [["factory.json", { defaultModel: "auto" }], ["agents/orchestrator/agent.json", { model: "auto" }]] as const)
  writeFileSync(join(dir, "team", file), B({ ...JSON.parse(readFileSync(join(dir, "team", file), "utf8")), ...change }));
for (const a of [["init", "-q", "-b", "dev"], ["config", "user.name", "T"], ["config", "user.email", "t@example.test"], ["commit", "-q", "--allow-empty", "-m", "first"]]) Bun.spawnSync(["git", ...a], { cwd });
await factoryCommand(["init", "--defaults", "--template", join(dir, "team")], undefined, () => {}, { root, cwd });
startLocalRelay(W, { publicUrl: PUBLIC, googleClientId: CLIENT_ID, workspaceDomain: DOMAIN, port: relayPort }, remote);
requestOwner({ sub: "sub-" + OWNER, email: OWNER } as Parameters<typeof requestOwner>[0], W, remote);
approveOwner({ handle: ownerState(W, remote).pending[0]!.handle, email: OWNER, workspace: W }, remote);

const real = userInfo().homedir, params = ["CLAUDE=.claude", "CODEX=.codex", "LOXOMI=.loxomi", "KEYS=Library/Keychains"].flatMap(x => ["-D", x.replace("=", "=" + real + "/")]);
// This Mac's own logins, browser and Keychain stay out of reach, and so does the network.
const profile = SEALED + `(deny network-outbound (remote ip "*:*"))
(allow network-outbound (remote ip "localhost:*"))
(deny mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd.xpc") (global-name-regex #"^com\\.apple\\.(lsd|coreservices)"))
(deny process-exec (literal "/usr/bin/open") (literal "/usr/bin/security") (literal "/usr/bin/osascript"))
(deny file-read* (subpath (param "CLAUDE")) (subpath (param "CODEX")) (subpath (param "LOXOMI")) (subpath (param "KEYS")))
`;
const sealed = (argv: string[]) => ["/usr/bin/sandbox-exec", ...params, "-p", profile, ...argv], lines: string[] = [];
const hear = async (from: string, s: ReadableStream<Uint8Array>) => { const d = new TextDecoder(); let rest = ""; for await (const c of s) { const all = (rest + d.decode(c, { stream: true })).split("\n"); rest = all.pop()!; for (const l of all) { lines.push(from + " " + l); show(from, l); } } };
const lmEnv = { HOME: lmHome, PATH: join(lmHome, "bin") + ":/usr/bin:/bin:/usr/sbin:/sbin", USER: "owner", TMPDIR: dir, LANG: "en_US.UTF-8", DISABLE_AUTOUPDATER: "1" };
type Child = ReturnType<typeof spawn>;
const spawn = (from: string, argv: string[], more: Record<string, string>) => { const p = Bun.spawn(sealed(argv), { cwd, env: { ...lmEnv, ...more }, stdin: "pipe", stdout: "pipe", stderr: "pipe" }); void hear(from, p.stdout); void hear(from, p.stderr); return p; };
const stop = async (p: Child) => { p.kill("SIGTERM"); if (await Promise.race([p.exited, Bun.sleep(8000)]) === undefined) { p.kill("SIGKILL"); await p.exited; } };
let relay: Child, host = 0;
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function stopHost() { if (host && alive(host)) { process.kill(host, "SIGTERM"); await until("LM to stop", () => !alive(host)).catch(() => process.kill(host, "SIGKILL")); } }
/** What LM wrote so far. Its log is a file, since it runs detached. */
const hostLog = () => existsSync(join(dir, "host.log")) ? readFileSync(join(dir, "host.log"), "utf8").trim().split("\n") : [];
async function startRelay() {
  relay = spawn("relay", [process.execPath, join(repo, "packages/cli/src/remoteRelayChild.ts"), remote], { BUN_OPTIONS: "--preload=" + join(dir, "google.ts") });
  await until("the relay", async () => { if (relay.exitCode !== null) throw new Error(lines.slice(-5).join("\n")); return (await fetch(`http://127.0.0.1:${relayPort}/healthz`).catch(() => null))?.ok; });
}
const lmPort = free(), local = () => JSON.parse(readFileSync(join(root, "servers", W + ".json"), "utf8")) as { base: string; token: string };
async function http(method: string, path: string, body?: unknown) {
  const d = local(), res = await fetch(d.base + path, { method, headers: { authorization: "Bearer " + d.token, "content-type": "application/json" }, ...(body ? { body: B(body) } : {}) });
  const json = await res.json().catch(() => null) as any;
  if (!res.ok) throw new Error(method + " " + path + ": " + res.status + " " + B(json));
  return json;
}
const connected = () => { try { return JSON.parse(readFileSync(join(remote, "connector-status.json"), "utf8")) as { state: string; mcpUrl?: string }; } catch { return null; } };
async function startHost() {
  // Under launchd, as LM starts its hosts. An LM below another LM is an agent's, and may not use a connection (outside/caller.ts).
  const started = Bun.spawnSync(["/bin/sh", "-c", `"$@" </dev/null >>'${dir}/host.log' 2>&1 & echo $!`, "sh", ...sealed([process.execPath, "--no-env-file", join(repo, "packages/cli/src/main.ts"), "serve", "--agents", "--mode", "claude", "--port", String(lmPort)])],
    { cwd, env: { ...lmEnv, BUN_OPTIONS: "--preload=" + join(dir, "host.ts") } });
  host = Number(started.stdout.toString());
  await until("LM", async () => { if (!alive(host)) throw new Error("LM ended: " + hostLog().slice(-15).join("\n")); return http("GET", "/agents").catch(() => null); });
  await until("the connector", () => connected()?.state === "connected" && connected()?.mcpUrl);
}
/** What a person does in Settings on the hosted page, through the relay and the connector. */
const json = { "content-type": "application/json" }, send = providers.fetch();
async function onPage(person: string, body: object) {
  const res = await send(PUBLIC + "/v1/factory", { method: "POST", headers: { ...json, origin: PUBLIC, authorization: "Bearer " + await iss.token(person) }, body: B({ project: W, ...body }) });
  return { status: res.status, body: await res.json() as any };
}
/** A new key from the lines that Settings gives to paste. */
async function newKey(person: string, name: string) {
  const factory = (await http("GET", "/factories")).factories[0].id as string, settings = (await onPage(person, { op: "connections", factory })).body;
  is([settings.address, settings.local], [PUBLIC + "/mcp", false]);
  const made = await onPage(person, { op: "connection-add", factory, name, via: "key", agent: settings.agents.find((a: any) => a.preselected).id });
  // The owner's page gets the connection itself, a teammate's the host's answer around it.
  const connection = made.body.connection ?? made.body, line = connection.ways[0].paste as string, key = /^claude mcp add --scope user --transport http lm-project https:\/\/lm\.example\/mcp --header "Authorization: Bearer (lmk_[\w-]+)"$/.exec(line)?.[1];
  if (!key) throw new Error("no key in " + line);
  secrets.add(key);
  const shown = (await onPage(person, { op: "connections", factory })).body.connections as { id: string; name: string; via: string }[];
  if (B(shown).includes(key)) throw new Error("the key shows again");
  return { key, id: connection.id as string, factory, remove: (id: string) => onPage(person, { op: "connection-remove", factory, id, confirm: id }), shown };
}
const inDb = (sql: string) => { const files = readdirSync(root, { recursive: true }).map(String).filter(f => f.endsWith("outside.db")); const db = new Database(join(root, files[0]!)); try { return db.query(sql).all() as any[]; } finally { db.close(); } };
/** Every access token's hour is over. */
const later = () => inDb("UPDATE mcp_tokens SET until = 0 WHERE kind = 'access' RETURNING hash");

// ---- the program elsewhere ------------------------------------------------------------------------------------------------
// Claude Code keeps its sign-ins in the Keychain through this program. Here they are files.
put("bin/security", `#!${process.execPath} --no-env-file
const { readFileSync, rmSync, writeFileSync } = require("fs");
const run = a => { const v = f => { const i = a.indexOf(f); return i < 0 ? undefined : a[i + 1]; }, file = ${B(away)} + "/kept-" + Buffer.from(v("-s") ?? "").toString("hex");
  try {
    if (a[0] === "add-generic-password") writeFileSync(file, v("-X") ? Buffer.from(v("-X"), "hex") : v("-w"));
    else if (a[0] === "find-generic-password") console.log(readFileSync(file, "utf8"));
    else if (a[0] === "delete-generic-password") rmSync(file);
  } catch { console.error("security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain."); process.exit(44); } };
const args = process.argv.slice(2);
if (args[0] === "-i") for (const line of readFileSync(0, "utf8").split("\\n").filter(Boolean)) run([...line.matchAll(/"((?:[^"\\\\]|\\\\.)*)"|(\\S+)/g)].map(m => m[1] ?? m[2]));
else run(args);
`, 0o700);
const person = { ui: join(repo, "apps/factory-ui"), dir, proxy: providers.env().HTTPS_PROXY!, ca: join(providers.dir, "ca.pem"), tokenFile: put("token", await iss.token(OWNER)), log };
put("person.json", B(person));
put("browser", `#!/bin/sh\nPERSON=${dir}/person.json exec ${process.execPath} --no-env-file ${repo}/packages/remote/test/page-person.ts "$@" >>${dir}/browser.out 2>&1\n`, 0o700);
put("away/.claude/settings.json", B({ env: { ENABLE_TOOL_SEARCH: "false" } }));
put("away/.codex/auth.json", B(fakeChatgptLogin("t@example.test")));
put("away/.codex/config.toml", `mcp_oauth_credentials_store = "file"\napproval_policy = "never"\nsandbox_mode = "danger-full-access"\n[features]\nresponses_websockets = false\n`);
const env = { HOME: away, PATH: join(dir, "bin") + ":" + process.env.PATH!, USER: "t", TMPDIR: dir, SHELL: "/bin/zsh", LANG: "en_US.UTF-8", BROWSER: join(dir, "browser"), DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", ANTHROPIC_API_KEY: "stub", ...providers.env() };
async function cli(argv: string[], o: { tty?: boolean; more?: Record<string, string>; onText?: (s: string) => void } = {}) {
  let text = "";
  const at = { cwd: work, env: { ...env, ...o.more } }, add = (t: string) => { text += t; o.onText?.(text); };
  const p = o.tty ? Bun.spawn(sealed(argv), { ...at, env: { ...at.env, TERM: "xterm-256color" }, terminal: { cols: 400, rows: 50, data: (_t, d) => add(new TextDecoder().decode(d)) } }) : Bun.spawn(sealed(argv), { ...at, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => p.kill("SIGKILL"), 60_000);
  if (!o.tty) await Promise.all([p.stdout, p.stderr].map(async s => { const d = new TextDecoder(); for await (const c of s as ReadableStream<Uint8Array>) add(d.decode(c, { stream: true })); }));
  await p.exited; clearTimeout(timer);
  show(argv.slice(0, 4).join(" "), text);
  for (const s of Bun.spawnSync(["/usr/bin/grep", "-rhoE", "lm[a-z]_[0-9a-f]{16}_[A-Za-z0-9_-]{43}", away]).stdout.toString().split("\n").filter(Boolean)) secrets.add(s);
  return text;
}
/** Every key, token and code of this run. */
const secrets = new Set([readFileSync(connectorSecretPath(remote), "utf8").trim()]);
const ask = (server: string, text: string, more: Record<string, string> = {}) => cli(engine === "claude" ? ["claude", "-p", `ASK ${server} ${text}`, "--allowedTools", "mcp__" + server] : ["codex", "exec", "--skip-git-repo-check", `ASK ${server} ${text}`], { more });
/** The stand-in model answers in no time. When the program is still connecting then, it has no tools yet, and the person asks once more. */
const works = async (...a: Parameters<typeof ask>) => { const text = await ask(...a); if (!text.includes("NO TOOLS")) return text; console.log("     asked again: " + engine + " was still connecting"); return ask(...a); };
const steps = () => existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map(l => JSON.parse(l) as { step: string; page?: string }) : [];
const did = () => steps().map(s => s.step).join();
const chat = () => inDb("SELECT text FROM messages WHERE kind IN ('request','answer','addition')").map(r => r.text as string);

let failures = 0;
const check = async (name: string, run: () => Promise<unknown>) => {
  const t = performance.now(), took = () => " (" + ((performance.now() - t) / 1000).toFixed(1) + " s)";
  try { await run(); console.log("PASS " + engine + ": " + name + took()); } catch (e) { failures++; console.log("FAIL " + engine + ": " + name + took() + "\n  " + String((e as Error).message).slice(0, 1500)); }
};
const has = (text: string, ...words: (string | RegExp)[]) => { for (const w of words) if (typeof w === "string" ? !text.includes(w) : !w.test(text)) throw new Error("no " + w + " in: " + text.slice(-1200)); };
const is = (got: unknown, want: unknown) => { if (B(got) !== B(want)) throw new Error(B(got) + " is not " + B(want)); };
const ONCE = "signs in with Google,presses Connect,is back";
try {
  await startRelay(); await startHost();
  await check("LM's status names the address to paste", async () => is(connected()?.mcpUrl, PUBLIC + "/mcp"));
  await check("connects with only the address: one Google sign-in, one press of Connect", async () => {
    if (engine === "claude") {
      has(await cli(["claude", "mcp", "add", "--transport", "http", "lm", PUBLIC + "/mcp"]), "Added");
      has(await cli(["claude", "mcp", "login", "lm"], { tty: true }), "Authenticated");
    } else {
      let opened = false;
      has(await cli(["codex", "mcp", "add", "lm", "--url", PUBLIC + "/mcp"], { onText: t => { const url = /https?:\/\/\S+\/oauth\/authorize\S+/.exec(t)?.[0]; if (url && !opened) { opened = true; Bun.spawn([join(dir, "browser"), url]); } } }), "Successfully logged in");
    }
    is(did(), ONCE);
    console.log("     the page: " + steps()[1]!.page);
  });
  await check("sends a request and gets LM's answer", async () => has(await works("lm", "Please do REQUEST-one"), "LM-ANSWER to REQUEST-one"));
  await check("the access token ended, and the relay, the connector and LM restarted", async () => {
    await stopHost(); await stop(relay); later();
    await startRelay(); await startHost();
    has(await works("lm", "Please do REQUEST-two"), "LM-ANSWER to REQUEST-two");
  });
  await check("two sessions that renew at the same moment both go on", async () => {
    later();
    const both = await Promise.all([works("lm", "Please do REQUEST-left"), works("lm", "Please do REQUEST-right")]);
    for (const text of both) has(text, "LM-ANSWER");
    later();
    has(await works("lm", "Please do REQUEST-three"), "LM-ANSWER to REQUEST-three");
  });
  await check("the computer is off: the answer says so, nothing is sent, and later it goes on by itself", async () => {
    await stopHost(); later();
    const began = performance.now();
    has(await ask("lm", "Please do REQUEST-lost"), "Nothing was sent");
    console.log("     the whole run took " + ((performance.now() - began) / 1000).toFixed(1) + " s");
    await startHost();
    is(chat().some(t => t.includes("REQUEST-lost")), false);
    has(await works("lm", "Please do REQUEST-back"), "LM-ANSWER to REQUEST-back");
  });
  await check("the person was asked nothing in all of that", async () => is(did(), ONCE));
  let mine!: Awaited<ReturnType<typeof newKey>>, key = "";
  await check("a key, no browser", async () => {
    mine = await newKey(OWNER, "Server");
    key = mine.key;
    if (engine === "claude") has(await cli(["claude", "mcp", "add", "--transport", "http", "keyed", PUBLIC + "/mcp", "--header", "Authorization: Bearer " + key]), "Added");
    else has(await cli(["codex", "mcp", "add", "keyed", "--url", PUBLIC + "/mcp", "--bearer-token-env-var", "LM_KEY"]), "Added");
    has(await works("keyed", "Please do REQUEST-key", { LM_KEY: key }), "LM-ANSWER to REQUEST-key");
    is(did(), ONCE);
  });
  await check("a connection that is removed in LM ends at once, the other one stays", async () => {
    is(mine.shown.map(c => c.via).sort(), ["key", "sign-in"]);
    is((await mine.remove(mine.shown.find(c => c.via === "sign-in")!.id)).status, 200);
    const text = await ask("lm", "Please do REQUEST-late");
    if (/LM-ANSWER/.test(text)) throw new Error(text);
    is(chat().some(t => t.includes("REQUEST-late")), false);
    has(await works("keyed", "Please do REQUEST-stays", { LM_KEY: key }), "LM-ANSWER to REQUEST-stays");
  });
  await check("a teammate: their own connection, a code that is used twice, and out at once when they are removed", async () => {
    const page = (body: object) => onPage(BEN, body), factory = (await http("GET", "/factories")).factories[0].id as string;
    const program = "https://claude.ai/oauth/claude-code-client-metadata", back = "http://localhost:7001/callback", token = async (form: Record<string, string>) => {
      const res = await send(PUBLIC + "/oauth/token", { method: "POST", body: new URLSearchParams({ client_id: program, resource: PUBLIC + "/mcp", ...form }) }), body = await res.json() as Record<string, string>;
      for (const s of [body.access_token, body.refresh_token]) if (s) secrets.add(s);
      return { status: res.status, body };
    };
    const call = async (bearer: string, name: string, args: object = {}) => { const res = await send(PUBLIC + "/mcp", { method: "POST", headers: { ...json, accept: "application/json, text/event-stream", authorization: "Bearer " + bearer }, body: B({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) }); return { status: res.status, text: await res.text() }; };
    const signIn = async () => {
      const verifier = b64(), request = String(new URLSearchParams({ response_type: "code", client_id: program, redirect_uri: back, code_challenge: challengeOf(verifier), code_challenge_method: "S256", state: "s", resource: PUBLIC + "/mcp" }));
      const choices = await page({ op: "connect-choices", request });
      if (choices.status !== 200) return choices;
      const code = new URL((await page({ op: "connect-approve", request, agent: choices.body.agents.find((a: any) => a.preselected).id })).body.to).searchParams.get("code")!;
      secrets.add(code);
      return { ...choices, form: { grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: back } };
    };
    if ((await signIn()).status === 200) throw new Error("someone who is no member connected");
    const { enrollmentToken } = await http("PUT", `/factories/${factory}/members/${encodeURIComponent(BEN)}`, { role: "user", reissue: true });
    is((await page({ op: "enroll", enrollmentToken })).status, 200);
    const one = await signIn() as any, first = await token(one.form);
    has((await call(first.body.access_token!, "list_work")).text, /ben/i);
    is([(await token(one.form)).body.error, (await call(first.body.access_token!, "list_work")).status], ["invalid_grant", 401]);
    const again = await token((await signIn() as any).form);
    is((await call(again.body.access_token!, "list_work")).status, 200);
    is((await http("GET", "/mcp/connections")).connections.length, 1);   // the owner sees only their own
    const ci = await newKey(BEN, "CI");
    is(ci.shown.map(c => c.via).sort(), ["key", "sign-in"]);
    is((await call(ci.key, "list_work")).status, 200);
    is((await ci.remove(ci.id)).status, 200);
    is((await call(ci.key, "list_work")).status, 401);
    await http("DELETE", `/factories/${factory}/members/${encodeURIComponent(BEN)}`);
    is([(await call(again.body.access_token!, "list_work")).status, (await token({ grant_type: "refresh_token", refresh_token: again.body.refresh_token! })).body.error], [401, "invalid_grant"]);
  });
  if (process.env.LM_RELAY_JS) await check("all of that went through the relay of the release", async () => is(lines.some(l => l.includes("release.relay")), true));
  await check("no secret and no message outside the two computers' own files", async () => {
    if (secrets.size < 9) throw new Error("too few secrets to look for: " + secrets.size);
    const all = [...lines, ...hostLog()].join("\n"), fromRelay = lines.filter(l => l.startsWith("relay ")).join("\n");
    has(fromRelay, '"event":"mcp.message"', '"event":"mcp.token"');
    for (const w of secrets) if (all.includes(w)) throw new Error("a secret is in the output of LM or the relay");
    for (const w of ["REQUEST-", "LM-ANSWER"]) if (fromRelay.includes(w)) throw new Error(w + " is in the relay's log");
    // Everything LM and the relay wrote. The relay's own folder is remote/relay.
    for (const file of readdirSync(root, { recursive: true }).map(String).filter(f => statSync(join(root, f)).isFile() && !f.endsWith("connector.secret"))) {
      const text = readFileSync(join(root, file), "latin1");
      if ([...secrets].some(s => text.includes(s))) throw new Error("a secret is in " + file);
      if (file.startsWith("remote/") && /REQUEST-|LM-ANSWER/.test(text)) throw new Error("a message is in " + file);
    }
    console.log("     looked for " + secrets.size + " secrets in " + (lines.length + hostLog().length) + " lines of output and everything under ~/.loxomi");
  });
} catch (e) { failures++; console.log("FAIL " + engine + ": " + String((e as Error).stack)); }
finally {
  await stopHost();
  if (relay! && relay.exitCode === null) await stop(relay);
  if (process.env.LM_SHOW) for (const l of hostLog()) show("host", l);
  providers.stop();
  if (existsSync(join(dir, "browser.out")) && readFileSync(join(dir, "browser.out"), "utf8").trim()) console.log("the page said: " + readFileSync(join(dir, "browser.out"), "utf8").slice(0, 1500));
  if (process.argv.includes("--keep")) console.log("Kept " + dir); else rmSync(dir, { recursive: true, force: true });
}
process.exit(failures ? 1 : 0);

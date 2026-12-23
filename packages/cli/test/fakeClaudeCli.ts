// A FAKE `claude` executable for the usage-read and usage-sign-in fixtures.
// No real binary, sign-in, browser, credential, provider call or /usage run is
// ever involved. A /bin/sh wrapper records the environment it was started with
// (this sandbox strips the environment of bun processes) and runs a Bun program
// that answers like Claude Code would:
//   - `--version`: the `version` file (counted in `vcount`);
//   - `auth login`: prints a sign-in URL (the code page), opens the loopback page
//     with BROWSER (else records a system open), listens on 127.0.0.1 for the
//     browser's return, and finishes as the email that the "browser" (callback
//     file or GET /callback) or a pasted `code-<email>` names, keeping a synthetic
//     sign-in {email} in <CLAUDE_CONFIG_DIR>/.credentials.json;
//   - `auth status`: the documented fields (loggedIn, authMethod, apiProvider,
//     configDirectory), exit 0 when signed in, 1 when not;
//   - `auth logout`: removes the synthetic sign-in (or fails with `logout.fails`);
//   - an Agent SDK session (`--input-format stream-json`): records its argument
//     list, environment names, privacy-variable values and cwd listing, answers
//     the SDK's initialize request with a command list and the account of the
//     directory's sign-in, and only if a user message arrives records it and
//     prints the scripted messages: `out.<n>`/`out`, else the figures recorded
//     for the signed-in email, else an authentication failure;
//   - anything else: an agent turn, whose full environment is recorded.
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const WRAPPER = (bun: string) => `#!/bin/sh
D="$(/usr/bin/dirname "$0")"
/usr/bin/env > "$D/envdump.$$"
exec "${bun}" "$D/fake.js" "$D/envdump.$$" "$@"
`;

const PROGRAM = String.raw`
const fs = require("fs"), path = require("path");
const D = path.dirname(process.argv[1]);
const ENV = {};
for (const line of fs.readFileSync(process.argv[2], "utf8").split("\n")) { const i = line.indexOf("="); if (i > 0) ENV[line.slice(0, i)] = line.slice(i + 1); }
fs.unlinkSync(process.argv[2]);
for (const k of ["PWD", "SHLVL", "_", "OLDPWD"]) delete ENV[k]; // added by the wrapper's shell
const args = process.argv.slice(3);
const C = ENV.CLAUDE_CONFIG_DIR || path.join(D, "default-config");
const at = (f) => path.join(D, f);
const has = (f) => fs.existsSync(at(f));
const read = (f) => fs.readFileSync(at(f), "utf8");
// Concurrent starts each take their own number: the first exclusive create of <f>.slot.<n> wins.
const bump = (f) => {
  for (let n = 1; ; n++) {
    try { fs.closeSync(fs.openSync(at(f + ".slot." + n), "wx")); } catch { continue; }
    fs.writeFileSync(at(f + ".tmp." + n), String(n)); fs.renameSync(at(f + ".tmp." + n), at(f));
    return n;
  }
};
const log = (name, v) => fs.appendFileSync(at(name), JSON.stringify(v) + "\n");
const creds = path.join(C, ".credentials.json");
const signedIn = () => { if (fs.existsSync(path.join(C, ".expired"))) return null; try { return JSON.parse(fs.readFileSync(creds, "utf8")).email; } catch { return null; } };
const write = (o) => process.stdout.write(JSON.stringify(o) + "\n");
(async () => {
  if (args[0] === "--version") { bump("vcount"); process.stdout.write(read("version")); process.exit(0); }
  // An agent turn (claude.ts) runs -p; an Agent SDK session streams its input with no -p.
  const kind = args[0] === "auth" ? "auth " + args[1] : args.includes("-p") ? "agent" : args.includes("--input-format") ? "sdk" : "agent";
  log("calls", { kind, args, dir: ENV.CLAUDE_CONFIG_DIR === undefined ? null : path.basename(C), cwd: process.cwd(),
    cwdEntries: fs.readdirSync(process.cwd()).length, env: Object.keys(ENV).sort(), fullLink: ENV.CLAUDE_CODE_FULL_SIGN_IN_LINK ?? null });
  if (kind === "auth login") {
    const url = has("login.url") ? read("login.url").trim() : "https://claude.ai/oauth/authorize?code=true&client_id=synthetic&state=s1";
    const finish = (email) => {
      if (!email) { console.log("Login failed"); process.exit(1); }
      fs.mkdirSync(C, { recursive: true });
      fs.writeFileSync(creds, JSON.stringify({ email }));
      console.log("Login successful");
      process.exit(0);
    };
    // As 2.1.346 does (task 33): a listener on 127.0.0.1:<random port> for the browser's return, and the same login's
    // page that returns there, opened with the program BROWSER names, else the system opener. Here the system opener
    // is only recorded (opened.system), never run. GET /callback?code=code-<email>&state=s1 finishes the login.
    const server = require("http").createServer((req, res) => {
      const q = new URL(req.url, "http://localhost").searchParams;
      const code = q.get("code") || "";
      log("callbacks", { path: new URL(req.url, "http://localhost").pathname, state: q.get("state") });
      res.end("ok");
      if (q.get("state") === "s1" && code.startsWith("code-")) finish(code.slice(5));
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const port = server.address().port;
    server.unref();
    const loopback = has("login.loopback") ? read("login.loopback").trim().replace("{port}", String(port))
      : "https://claude.ai/oauth/authorize?client_id=synthetic&state=s1&redirect_uri=" + encodeURIComponent("http://localhost:" + port + "/callback");
    console.log("Opening your browser to sign in...");
    if (ENV.BROWSER) require("child_process").spawn(ENV.BROWSER, [loopback], { stdio: "ignore", env: ENV }).on("error", () => {});
    else log("opened.system", { url: loopback });
    console.log("If it didn't open, visit: " + url);
    process.stdout.write("Paste code here if prompted > ");
    let buf = "";
    process.stdin.on("data", (d) => { buf += d; const i = buf.indexOf("\n"); if (i >= 0) { log("codes", { length: i }); const c = buf.slice(0, i); finish(c.startsWith("code-") ? c.slice(5) : null); } });
    setInterval(() => { if (has("callback")) { const e = read("callback").trim(); fs.unlinkSync(at("callback")); finish(e); } }, 15);
    // Never outlive the test: stop when the parent closes stdin, and after 30 s at most.
    process.stdin.on("end", () => process.exit(1));
    setTimeout(() => process.exit(1), 30_000).unref?.();
    return;
  }
  if (kind === "auth status") {
    const email = signedIn();
    console.log(JSON.stringify(email
      ? { loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", email, configDirectory: C, loginExpiresAt: null }
      : { loggedIn: false, authMethod: "none", apiProvider: "firstParty", configDirectory: C, loginExpiresAt: null }));
    process.exit(email ? 0 : 1);
  }
  if (kind === "auth logout") {
    log("logouts", path.basename(C));
    if (has("logout.fails")) process.exit(1);
    fs.rmSync(creds, { force: true });
    process.exit(0);
  }
  if (kind === "sdk") {
    const n = bump("count");
    const pick = (f) => has(f + "." + n) ? f + "." + n : f;
    fs.writeFileSync(at("args." + n), args.join("\n") + "\n");
    fs.writeFileSync(at("env." + n), Object.keys(ENV).sort().join("\n") + "\n");
    fs.writeFileSync(at("privacy." + n), JSON.stringify({ CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: ENV.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, DISABLE_NONESSENTIAL_TRAFFIC: ENV.DISABLE_NONESSENTIAL_TRAFFIC }));
    fs.writeFileSync(at("cwd." + n), process.cwd() + "\n" + fs.readdirSync(process.cwd()).join(","));
    const email = signedIn();
    log("sessions", { n, dir: ENV.CLAUDE_CONFIG_DIR === undefined ? null : path.basename(C), email });
    const mode = has(pick("init")) ? read(pick("init")).trim() : "ok";
    if (mode === "exit") process.exit(1);
    // The account initialize reports (AccountInfo): the directory's sign-in, with per-email overrides.
    let account = email ? { email, organization: "Synthetic Org", subscriptionType: "max", tokenSource: "claude.ai", apiProvider: "firstParty" } : {};
    if (email && has("account." + email)) {
      for (const [k, v] of Object.entries(JSON.parse(read("account." + email)))) { if (v === null) delete account[k]; else account[k] = v; }
    }
    if (has(pick("account"))) account = JSON.parse(read(pick("account")));
    const held = () => has("hold") || has("hold." + n);
    const answer = async () => {
      while (held()) await new Promise((r) => setTimeout(r, 15));
      if (has(pick("out"))) return process.stdout.write(read(pick("out")));
      if (email && has("usage." + email)) return process.stdout.write(read("usage." + email));
      write({ type: "assistant", parent_tool_use_id: null, message: { role: "assistant", content: [], usage: {} }, error: "authentication_failed" });
      write({ type: "result", subtype: "success", is_error: true, num_turns: 0, total_cost_usd: 0, usage: {}, modelUsage: {}, local_command: "usage", session_id: "synthetic" });
    };
    let buf = "";
    process.stdin.on("data", (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        const m = JSON.parse(line);
        if (m.type === "control_request" && m.request.subtype === "initialize") {
          if (has("sleep")) continue;
          if (mode === "error") { write({ type: "control_response", response: { subtype: "error", request_id: m.request_id, error: "synthetic" } }); continue; }
          write({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response: {
            commands: JSON.parse(read(pick("commands"))), agents: [], output_style: "default", available_output_styles: [], models: [], account } } });
        } else if (m.type === "control_request") {
          write({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response: {} } });
        } else if (m.type === "user") {
          log("users." + n, m.message);
          log("usage", { n, dir: ENV.CLAUDE_CONFIG_DIR === undefined ? null : path.basename(C), email });
          void answer();
        }
      }
    });
    process.stdin.on("end", () => process.exit(0));
    return;
  }
  // An agent turn (claude.ts): record the whole environment it was given, then end the turn.
  const k = fs.readdirSync(D).filter((x) => x.startsWith("agent-env.")).length + 1;
  fs.writeFileSync(at("agent-env." + k), JSON.stringify(Object.entries(ENV).sort(([a], [b]) => a < b ? -1 : 1)));
  for await (const line of console) {
    console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "s" }));
    console.log(JSON.stringify({ type: "result", subtype: "success", session_id: "s", result: "done" }));
    break;
  }
})();
`;

/** Claude Code's own rows as this CLI marks them (SlashCommand.builtin), plus one more of its own. */
export const BUILTIN_USAGE = [
  { name: "usage", description: "Show plan usage limits", argumentHint: "", aliases: ["cost", "stats"], builtin: true },
  { name: "help", description: "Show help", argumentHint: "", builtin: true },
];

export type FakeClaude = ReturnType<typeof fakeClaude>;
type Call = { kind: string; args: string[]; dir: string | null; cwd: string; cwdEntries: number; env: string[]; fullLink: string | null };

/** A fake `claude` in its own new directory under `parent` (claudeCodeVersion caches per path). */
export function fakeClaude(parent: string, version = "2.1.346 (Claude Code)") {
  const dir = mkdtempSync(join(parent, "fake-claude-"));
  const bin = join(dir, "claude");
  writeFileSync(join(dir, "fake.js"), PROGRAM);
  writeFileSync(bin, WRAPPER(process.execPath));
  chmodSync(bin, 0o755);
  writeFileSync(join(dir, "version"), version + "\n");
  writeFileSync(join(dir, "commands"), JSON.stringify(BUILTIN_USAGE));
  const file = (name: string, n?: number) => join(dir, n ? name + "." + n : name);
  const jsonl = (name: string) => existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  const lines = (...m: object[]) => m.map((x) => JSON.stringify(x)).join("\n") + "\n";
  const count = (name: string) => readdirSync(dir).filter((x) => x.startsWith(name + ".slot.")).length;
  return {
    bin, dir,
    /** SDK sessions started so far (`--version` runs are not counted). */
    runs: () => count("count"),
    /** `claude --version` runs. */
    versions: () => count("vcount"),
    /** Every start except --version, in order. */
    calls: () => jsonl("calls") as Call[],
    /** SDK sessions: which directory each ran in and the sign-in it found there. */
    sessions: () => jsonl("sessions") as { n: number; dir: string | null; email: string | null }[],
    /** User messages that reached any session (the gate's sends), with the directory and sign-in. */
    usageRuns: () => jsonl("usage") as { n: number; dir: string | null; email: string | null }[],
    /** User messages session n received. */
    users: (n: number) => jsonl("users." + n),
    logouts: () => jsonl("logouts") as string[],
    codes: () => jsonl("codes") as { length: number }[],
    out: (m: object[], n?: number) => writeFileSync(file("out", n), lines(...m)),
    /** The command list the session's initialize answer carries. */
    commands: (c: unknown, n?: number) => writeFileSync(file("commands", n), JSON.stringify(c)),
    /** The exact account initialize reports for session n (or every session). */
    account: (a: object, n?: number) => writeFileSync(file("account", n), JSON.stringify(a)),
    /** Overrides on the account of one signed-in email (null deletes a field). */
    accountOf: (email: string, a: Record<string, unknown>) => writeFileSync(join(dir, "account." + email), JSON.stringify(a)),
    /** "exit": exit 1 before answering; "error": answer initialize with an error. */
    init: (mode: "exit" | "error", n?: number) => writeFileSync(file("init", n), mode),
    /** The /usage answer for one signed-in email. */
    figures: (email: string, messages: object[]) => writeFileSync(join(dir, "usage." + email), lines(...messages)),
    hold: () => writeFileSync(join(dir, "hold"), ""),
    release: (n?: number) => unlinkSync(file("hold", n)),
    /** Hold only session n's answer. */
    holdRun: (n: number) => writeFileSync(file("hold", n), ""),
    /** Never answer initialize: the read times out. */
    sleep: () => writeFileSync(join(dir, "sleep"), ""),
    /** The localhost redirect: the browser comes back and the login finishes as `email`. */
    callback: (email: string) => writeFileSync(join(dir, "callback"), email),
    /** Requests that reached a login's loopback listener: path and state only. */
    callbacks: () => jsonl("callbacks") as { path: string; state: string | null }[],
    /** Pages a login opened with the system opener because BROWSER was not set (never actually opened here). */
    systemOpens: () => jsonl("opened.system") as { url: string }[],
    file: (name: string, value: string) => writeFileSync(join(dir, name), value),
    unfile: (name: string) => rmSync(join(dir, name), { force: true }),
    args: (n: number) => readFileSync(file("args", n), "utf8").split("\n").slice(0, -1),
    env: (n: number) => readFileSync(file("env", n), "utf8").split("\n").filter(Boolean),
    privacy: (n: number) => JSON.parse(readFileSync(file("privacy", n), "utf8")) as Record<string, string | undefined>,
    cwd: (n: number) => { const [path, entries = ""] = readFileSync(file("cwd", n), "utf8").split("\n"); return { path: path!, entries }; },
    agentEnvs: () => readdirSync(dir).filter((x) => x.startsWith("agent-env.")).sort().map((x) => readFileSync(join(dir, x), "utf8")),
  };
}

// Recorded-shape SDK messages (Agent SDK TS reference: SDKSystemMessage init,
// SDKAssistantMessage with usage_report, SDKResultMessage with local_command).
export const init = { type: "system", subtype: "init", session_id: "synthetic", model: "synthetic-model" };
export const zero = { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
export const assistant = (extra: object = {}) => ({
  type: "assistant", uuid: "u1", session_id: "synthetic", parent_tool_use_id: null,
  message: { id: "m1", role: "assistant", model: "<synthetic>", content: [{ type: "text", text: "Usage report (synthetic)" }], usage: zero },
  ...extra,
});
export const result = (extra: object = {}) => ({
  type: "result", subtype: "success", is_error: false, num_turns: 0, result: "Usage report (synthetic)", stop_reason: null,
  total_cost_usd: 0, usage: zero, modelUsage: {}, permission_denials: [], local_command: "usage", session_id: "synthetic", ...extra,
});
export const report = (limits: unknown, extra: object = {}) => ({
  usage_report: {
    session: { total_cost_usd: 0, total_api_duration_ms: 0, total_duration_ms: 1, total_lines_added: 0, total_lines_removed: 0, model_usage: {} },
    rate_limits: limits === null ? null : { limits, extra_usage: { is_enabled: true, monthly_limit: 5000, used_credits: 1234, utilization: 24.68, currency: "USD" }, ...extra },
  },
});
export const usage = (limits: unknown) => [init, assistant(report(limits)), result()];

/** A temp directory removed by `cleanup`. */
export function tempDir(prefix: string, cleanup: (() => void)[]) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

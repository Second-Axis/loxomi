// FAKE Codex CLI for the packaged checks: `login status`, `login --device-auth` and the app-server calls LM makes
// (codex.ts, teamCredentials.ts codexClient). Its one reply lists the project folder it was started in. No network, no
// account. It is compiled to a program of its own, as the real Codex is: LM starts an account's Codex in a way that lets
// it start nothing else (memberCodex.ts), so a script, which needs its interpreter, can't stand in for it.
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const args = process.argv.slice(2), cmd = args.join(" ");
const home = process.env.HOME ?? homedir(), auth = join(process.env.CODEX_HOME || join(home, ".codex"), "auth.json");
const approved = () => existsSync(join(home, "approve-stub-login"));
const out = (m: unknown) => void process.stdout.write(JSON.stringify(m) + "\n");

if (args[0] === "--version") { console.log("codex-cli 0.0.0-stub"); process.exit(0); }
if (cmd.startsWith("login status")) {
  console.log(existsSync(auth) ? "Logged in using ChatGPT" : "Not logged in");
  process.exit(existsSync(auth) ? 0 : 1);
}
if (cmd.startsWith("login --device-auth")) {
  console.log("Open https://auth.openai.com/codex/device and enter ABCD-EFGHJ");
  // The test plays the person finishing the sign-in in the browser.
  for (let i = 0; i < 600 && !approved(); i++) await new Promise(r => setTimeout(r, 100));
  if (!approved()) process.exit(1);
  writeFileSync(auth, '{"stub":true}\n', { mode: 0o600 });
  console.log("Successfully logged in");
  process.exit(0);
}
if (args[0] !== "app-server") process.exit(2);

let turn = 0, cwd = process.cwd();
for await (const line of createInterface({ input: process.stdin })) {
  let m: { id?: number; method?: string; params?: Record<string, any> };
  try { m = JSON.parse(line); } catch { continue; }
  const { id, method = "", params: p = {} } = m;
  if (id === undefined || id === null) continue;
  if (method === "initialize") out({ id, result: {} });
  else if (method === "account/read") out({ id, result: { account: existsSync(auth) ? { type: "chatgpt", email: "dev@example.com", planType: "plus" } : null } });
  else if (method === "account/rateLimits/read") {
    const now = Math.floor(Date.now() / 1000);
    out({ id, result: { rateLimits: { primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: now + 9_000 },
      secondary: { usedPercent: 4, windowDurationMins: 10_080, resetsAt: now + 400_000 } } } });
  } else if (method === "model/list") out({ id, result: { data: [{ model: "gpt-6.3-astra", displayName: "GPT-6.3-Astra", isDefault: true,
    supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"].map(reasoningEffort => ({ reasoningEffort })) }] } });
  else if (/^thread\/(start|resume)$/.test(method)) {
    if (p.cwd) cwd = p.cwd;
    out({ id, result: { thread: { id: p.threadId ?? "stub-thread-" + process.pid }, model: p.model ?? "gpt-6.3-astra" } });
  } else if (method === "turn/start") {
    const turnId = "turn-" + ++turn, threadId = p.threadId;
    const files = readdirSync(cwd).filter(f => !f.startsWith(".")).sort();
    out({ id, result: { turn: { id: turnId } } });
    out({ method: "item/completed", params: { threadId, turnId, item: { id: "i" + turn, type: "agentMessage",
      text: `Hello from the stub Codex account. This project has: ${files.join(", ")}.` } } });
    out({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "completed" } } });
  } else if (method === "turn/steer") out({ id, result: { turnId: p.expectedTurnId } });
  else out({ id, error: { code: -32601, message: "stub" } });
}

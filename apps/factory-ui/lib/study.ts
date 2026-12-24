// "Bring your agents" on this computer (task 981): the page's requests about the study, answered by LM's own `lm bring api`
// here. They never go to the team: the only thing that leaves is `bring-agents`, which lib/team/relay.ts sends after the
// person pressed the button for it. In LM.app only, for the owner of this Mac, in a project that this Mac joined.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import { Failure } from "./projects";
import { setFolder } from "./team/store";
import type { Joined } from "./team/types";

type Body = Record<string, unknown>;
/** The exact fields of each op, besides op and project. `lm bring api` checks what is in them. */
export const studyOps: Record<string, string[]> = { "study-look": [], "study-choices": [], "study-folder": ["path"], "study-start": ["checkout", "engine", "signin", "instructions"],
  "study-stop": [], "study-write": ["text", "about"], "study-edit": ["id", "changes"], "study-preview": [], "study-sent": ["id"], "study-back": ["to"],
  "study-signin-start": ["label", "replace"], "study-signin-status": ["id"], "study-signin-code": ["id", "code"], "study-signin-cancel": ["id"] };
/** These get the team's Git addresses, by which LM knows the project's folder. */
const withRemotes = new Set(["study-choices", "study-folder", "study-start"]);
const TIMEOUT_MS = 60_000, MOST = 4_000_000;

export type Command = (request: Body, signal: AbortSignal) => Promise<unknown>;
/** The `lm` that LM.app uses now, from the file it keeps for this server (apps/desktop/src/main.ts). */
function lm(): { command: string; path: string } {
  try {
    const c = JSON.parse(readFileSync(process.env.LM_COMMAND_FILE ?? "", "utf8")) as { command?: unknown; path?: unknown };
    if (typeof c.command === "string" && isAbsolute(c.command) && typeof c.path === "string") return { command: c.command, path: c.path };
  } catch { /* said below */ }
  throw new Failure(503, "LM is still getting ready. Try again in a moment.", "not_ready");
}
const NOT_STARTED = "LM couldn't start its command on this Mac. Open LM's Home window to see why.";
function bring(what: string, more: { signal?: AbortSignal; timeout?: number } = {}): ChildProcessWithoutNullStreams {
  const { command, path } = lm(), { LANG, TMPDIR, USER } = process.env, home = process.env.HOME || homedir();
  // Nothing of this server's own environment, such as its port, goes along.
  return spawn(command, ["bring", what], { cwd: home, stdio: ["pipe", "pipe", "pipe"], ...more,
    env: { HOME: home, PATH: path, ...(LANG ? { LANG } : {}), ...(TMPDIR ? { TMPDIR } : {}), ...(USER ? { USER } : {}) } as unknown as NodeJS.ProcessEnv });
}
const run: Command = (request, signal) => new Promise((done, fail) => {
  const child = bring("api", { signal, timeout: TIMEOUT_MS });
  const out: Buffer[] = [];
  let size = 0, err = "";
  child.stdout.on("data", (b: Buffer) => { size += b.length; if (size > MOST) child.kill(); else out.push(b); });
  child.stderr.on("data", (b: Buffer) => { err = (err + b.toString("utf8")).slice(-2000); });
  child.stdin.on("error", () => { /* The answer says what happened. */ });
  child.on("error", () => fail(new Failure(503, NOT_STARTED, "not_ready")));
  child.on("close", (code, end) => {
    let answer: { ok?: unknown; error?: unknown } | null = null;
    try { answer = JSON.parse(Buffer.concat(out).toString("utf8")); } catch { /* said below */ }
    if (answer && "ok" in answer) done(answer.ok);
    else if (typeof answer?.error === "string") fail(new Failure(400, answer.error.slice(0, 600), "study"));
    else {
      // LM.app keeps this server's last lines for its Home window.
      if (!signal.aborted) console.error("lm bring gave no answer (" + (end ?? "exit " + code) + "). " + err.trim());
      fail(new Failure(503, "LM didn't answer. Try again.", "not_ready"));
    }
  });
  child.stdin.end(JSON.stringify(request));
});
let command = run;
/** Tests. */
export const useStudyCommand = (next?: Command) => { command = next ?? run; };

// "Sign in with Claude" for the study (packages/cli/src/bring/signins.ts). LM keeps the login on this computer. The team's
// Mac has no part in it. One process holds one sign-in while the person is at Claude's page, and ends with this server.
type Asked = { done: (view: Body) => void; fail: (e: Failure) => void };
const signinStatus: Record<string, number> = { invalid: 400, conflict: 409, duplicate: 409, not_found: 404, unavailable: 503, locked: 409 };
class Signin {
  id = "";
  private readonly child = bring("sign-in");
  private readonly asked: Asked[] = [];
  private over?: Failure;
  constructor() {
    let rest = "", err = "";
    this.child.stdout.on("data", (b: Buffer) => {
      const lines = (rest + b.toString("utf8")).split("\n");
      rest = lines.pop()!;
      for (const line of lines) this.answer(line);
    });
    this.child.stderr.on("data", (b: Buffer) => { err = (err + b.toString("utf8")).slice(-2000); });
    this.child.stdin.on("error", () => { /* Its end says what happened. */ });
    this.child.on("error", () => this.ended(new Failure(503, NOT_STARTED, "not_ready")));
    this.child.on("close", code => {
      if (code) console.error("lm bring sign-in ended (exit " + code + "). " + err.trim());
      this.ended(new Failure(404, "The sign-in ended. Start it again.", "not_found"));
    });
  }
  private answer(line: string) {
    const next = this.asked.shift();
    let a: { ok?: Body; error?: unknown; code?: unknown } = {};
    try { a = JSON.parse(line); } catch { /* said below */ }
    if (a.ok && typeof a.ok === "object") next?.done(a.ok);
    else next?.fail(new Failure(signinStatus[String(a.code)] ?? 500, typeof a.error === "string" ? a.error.slice(0, 300) : "LM didn't answer. Try again.", String(a.code ?? "internal")));
  }
  private ended(why: Failure) {
    this.over ??= why;
    for (const a of this.asked.splice(0)) a.fail(this.over);
  }
  ask(request: Body): Promise<Body> {
    return new Promise((done, fail) => {
      if (this.over) return fail(this.over);
      this.asked.push({ done, fail });
      this.child.stdin.write(JSON.stringify(request) + "\n");
    });
  }
  /** A sign-in that still waits is cancelled by this, and one that is done has nothing left to do. */
  end() { this.child.stdin.end(); }
}
let signin: Signin | undefined;
async function signIn(action: string, fields: Body): Promise<Body> {
  if (action === "start") {
    signin?.end();
    const mine = signin = new Signin();
    try {
      const view = await mine.ask({ action, ...fields });
      mine.id = String(view.id);
      return view;
    } catch (e) { mine.end(); throw e; }
  }
  const mine = signin;
  if (!mine || mine.id !== fields.id) throw new Failure(404, "The sign-in ended. Start it again.", "not_found");
  const view = await mine.ask({ action, ...(action === "code" ? { code: fields.code } : {}) });
  if (view.state !== "waiting") { mine.end(); if (signin === mine) signin = undefined; }
  return view;
}

export async function study(b: Body, team: Joined, signal: AbortSignal): Promise<unknown> {
  const op = b.op as string, project = team.project.id;
  if (!Object.keys(b).every(k => k === "op" || k === "project" || studyOps[op]!.includes(k))) throw new Failure(400, "Unexpected field.");
  const { op: _, project: _p, ...fields } = b;
  if (op.startsWith("study-signin-")) return signIn(op.slice("study-signin-".length), fields);
  const answer = await command({ action: op.slice("study-".length), key: project, ...fields, ...(withRemotes.has(op) ? { remotes: team.project.remotes } : {}) }, signal);
  // The folder the person confirmed is their folder of this project from now on.
  if (op === "study-start") setFolder(project, (answer as { checkout: string }).checkout);
  return answer;
}

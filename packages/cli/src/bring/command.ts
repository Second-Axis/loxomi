// `lm bring`: what LM.app runs on a teammate's computer for "Bring your agents" (task 981). The page's local server gives one
// request as JSON on stdin and gets one answer as JSON. Nothing here reaches the team: sending is the page's own, over
// the teammate's connection. `lm bring run` is the study, started by LM in the background. `lm bring sign-in` is one "Sign in with
// Claude" for it (signins.ts).
import { BringError } from "@secondaxis/core";
import { CLI } from "../commandName";
import { signinCommand } from "./signins";
import { Bring, BringProblem, type Deps } from "./store";

type Request = { action?: unknown; key?: unknown; [field: string]: unknown };
const FIELDS: Record<string, string[]> = { look: [], choices: ["remotes"], folder: ["path", "remotes"], start: ["checkout", "engine", "signin", "instructions", "remotes"], stop: [], write: ["text", "about"],
  edit: ["id", "changes"], preview: [], sent: ["id"], back: ["to"] };
export const HELP = `${CLI} bring   Bring your agents to a team

LM.app does this for you: open the team's project, then Settings › Teammates › Bring your agents. It reads your past Claude Code and
Codex sessions in the project, and the agents and skills you already have, on this computer and on your own account. It proposes
agents for the team. You choose, change and send them. Only what you select leaves this computer, without credentials, email
addresses and private paths. The owner of the team approves it once.`;

const invalid = (): never => { throw new BringProblem("Invalid request."); };
const text = (v: unknown) => typeof v === "string" ? v : invalid();
const words = (v: unknown) => v === undefined ? [] : Array.isArray(v) && v.length <= 20 && v.every((x) => typeof x === "string" && x.length <= 300) ? v as string[] : invalid();

export async function bringRequest(r: Request, deps: Deps = {}): Promise<unknown> {
  const action = text(r.action), allowed = Object.hasOwn(FIELDS, action) ? FIELDS[action]! : invalid();
  if (!Object.keys(r).every((k) => k === "action" || k === "key" || allowed.includes(k))) invalid();
  const bring = new Bring(text(r.key), deps);
  switch (action) {
    case "look": return bring.look();
    case "choices": return bring.choices(words(r.remotes));
    case "folder": return { path: bring.folder(text(r.path), words(r.remotes)) };
    case "start": return bring.start({ checkout: text(r.checkout), engine: r.engine as "claude" | "codex", remotes: words(r.remotes), ...(r.signin === undefined ? {} : { signin: text(r.signin) }), ...(r.instructions === undefined ? {} : { instructions: text(r.instructions) }) });
    case "stop": return bring.stop();
    case "write": return bring.write(text(r.text), r.about === undefined ? undefined : text(r.about));
    case "edit": return bring.edit(text(r.id), r.changes && typeof r.changes === "object" && !Array.isArray(r.changes) ? r.changes as Record<string, unknown> : invalid());
    case "preview": return bring.preview();
    case "sent": return bring.sent(text(r.id));
    default: return bring.back(r.to === "review" ? "review" : r.to === "start" ? "start" : invalid());
  }
}

export async function bringCommand(args: string[], deps: Deps = {}): Promise<number> {
  if (args[0] === "run" && args[1] && args[2]) { await new Bring(args[1], deps).run(args[2]); return 0; }
  if (args[0] === "sign-in") { await signinCommand(deps.accounts); process.exit(0); }
  if (args[0] !== "api") { console.log(HELP); return args.length && !["help", "--help", "-h"].includes(args[0]!) ? 1 : 0; }
  try {
    const input = await Bun.stdin.text();
    console.log(JSON.stringify({ ok: await bringRequest(JSON.parse(input) as Request, deps) }));
    return 0;
  } catch (e) {
    // Only LM's own words go to the screen as they are.
    const known = e instanceof BringProblem || e instanceof BringError;
    console.log(JSON.stringify({ error: known ? (e as Error).message : "LM couldn't do that. " + (e instanceof Error ? e.message : String(e)).slice(0, 200) }));
    return known ? 2 : 1;
  }
}

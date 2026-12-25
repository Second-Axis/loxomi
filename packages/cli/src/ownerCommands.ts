// Which lm commands an LM agent may run. A command that acts as the owner uses the owner's token or accounts, so the
// host would record what it does as the owner's own (task 504). An agent gets the reading commands, and those that start,
// stop or update a host or the page.
import { answerOf } from "@secondaxis/core/answer";
import { realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { Accounts } from "./accounts";
import { CLI } from "./commandName";
import { underAgent } from "./underAgent";
import { VERSION } from "./version";

const HELP = ["help", "--help", "-h"];
/** Whether this only prints help. Anywhere else the word is a message, a name or a value. */
function printsHelp([cmd = "", ...rest]: string[]) {
  if (HELP.includes(cmd)) return true;
  if (cmd === "chat" || cmd === "config") return false;
  const words = cmd === "attach" || cmd.startsWith("-") ? HELP.slice(1) : HELP;
  if (cmd === "remote" && rest[0] === "local" || cmd === "factory" && rest[0] === "init" && rest[1] !== "help") rest.shift();
  return rest.length === 1 && words.includes(rest[0]!);
}
/** Command -> the subcommands an agent may run. "" is the command by itself. */
const ALLOWED: Record<string, readonly string[] | "all"> = {
  serve: "all", gateway: "all", monitor: "all", memory: "all",
  accounts: ["list"],
  agents: ["", "list", "status", "start", "stop", "install", "uninstall", "prompt"],
  factory: ["", "inspect", "upgrade"],
  // open has its own check (webService.ts), which also covers the code it would print.
  web: ["", "status", "start", "stop", "restart", "open"],
  remote: ["local"],
  machines: ["", "list", "status", "hosts", "keys", "test", "check", "projects", "here", "up", "down", "daemon", "setup", "connect", "disconnect"],
  // The study uses the person's own accounts and past sessions. Only its help is for an agent.
  bring: [""],
  org: ["", "serve", "users"],
  config: ["show"],
  mcp: [],
};
/** The owner's own way to do it, for the refusal. */
const WAY: Record<string, string> = {
  accounts: "in Settings, under Accounts",
  remote: "in Settings, under Remote access",
  machines: "in LM.app, under Machines",
  bring: "in LM.app, in Settings, under Teammates",
};

/** Commands that always act as the owner. No command at all, or only options, opens a chat. */
const OWNER = ["send", "attach", "chat", "run"];
export const isCommand = (cmd: string) => OWNER.includes(cmd) || Object.hasOwn(ALLOWED, cmd);

/** The refusal for a command that acts as the owner. Undefined: an agent may run it, or there is no such command. */
export function ownerOnly(args: string[]): string | undefined {
  const [cmd = "", sub = "", third = "", fourth = ""] = args;
  if (VERSION.includes(cmd) || printsHelp(args)) return;
  const chat = !cmd || cmd.startsWith("-");
  if (!chat && !isCommand(cmd)) return;
  const allowed = Object.hasOwn(ALLOWED, cmd) ? ALLOWED[cmd]! : [];
  if (allowed === "all") return;
  // An option in place of a subcommand, such as `lm agents --json`, is the command by itself.
  const word = sub.startsWith("-") ? "" : sub;
  const reads = cmd === "agents" && word === "prompt" ? !fourth || fourth === "show" || (fourth.startsWith("-") && fourth !== "-")
    : cmd === "agents" && word === "dreaming" ? !third
    : cmd === "remote" ? word === "local" && (!third || third === "status" || third.startsWith("-"))
    : allowed.includes(word);
  if (reads) return;
  if (cmd === "send" || cmd === "attach") return "An agent can't write in a chat as the owner: the owner does that in LM, in that agent's chat.";
  const name = [CLI, chat ? "" : cmd, Object.hasOwn(ALLOWED, cmd) ? word : ""].filter(Boolean).join(" ");
  if (cmd === "mcp") return "An agent can't use a connection to LM from outside: the owner starts " + CLI + " mcp from their own clients.";
  if (chat || cmd === "chat" || cmd === "run") return "An agent can't start a chat as the owner: the owner runs " + name + " in their own terminal.";
  return "An agent can't run " + name + ", because it acts as the owner: the owner does that " + (WAY[cmd] ? WAY[cmd] + ", or " : "") + "in their own terminal.";
}

/** The home folder in the system's user record. Bun's userInfo() gives $HOME, which any job can set. */
function accountHome() {
  try {
    const { code, out } = answerOf(["/bin/sh", "-c", 'eval echo "~$(/usr/bin/id -un)"']), home = out.trim();
    return code === 0 && home.startsWith("/") ? home : undefined;
  } catch { return undefined; }
}
/** The empty home folder that LM's sandbox gives each command (sandbox.ts). An lm command there means the owner's LM. */
const SANDBOX_HOME = /\/loxomi-shell-[^/]+\/\.loxomi$/;
const real = (path: string) => { try { return realpathSync(path); } catch { return resolve(path); } };
/** Whether this LM folder is that of the person whose computer this is, not one that a job made in a home folder of its own.
 *  LM_TEST_OWNERS_FOLDER makes any folder count, for tests of the refusal. It can only refuse more. */
export function ownersFolder(root: string) {
  if (process.env.LM_TEST_OWNERS_FOLDER === "1" || SANDBOX_HOME.test(root)) return true;
  const home = accountHome();
  return !home || real(root) === real(join(home, ".loxomi"));
}

/** Refuses a command that acts as the owner when an LM agent runs it. */
export function refuseAgent(args: string[], root = new Accounts().root, agent = underAgent): string | undefined {
  const refusal = ownerOnly(args);
  return refusal && ownersFolder(root) && agent() ? refusal : undefined;
}

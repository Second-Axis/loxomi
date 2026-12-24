// `kill`, `pkill` and `killall` in the shells that Claude Code and Codex open for an LM agent (../shellGuard.ts). They
// reach only what the agent's own shells started, in this turn or an earlier one. On 2026-12-23 an agent's
// `pkill -f "sleep 300" -n` matched LM's hosts and stopped two of them (task 504).
import { dlopen } from "bun:ffi";
import { readdirSync, rmSync, statSync } from "node:fs";
import { constants } from "node:os";
import { join } from "node:path";

export interface Row { pid: number; parent: number; group: number; started: number; name: string; env: string }
export type Table = Map<number, Row>;

/** The shells that LM's agent opened (shell.sh), as long as something runs with their number: the shell itself, its process
 *  group or its session. Notes about the others are removed. */
export function shells(dir: string, table: Table, session: (pid: number) => number): Set<number> {
  const found = new Set<number>(), used = new Set([...table.values()].flatMap(row => [row.pid, row.group, session(row.pid)]));
  let names: string[] = [];
  try { names = readdirSync(dir); } catch { /* No shell yet. */ }
  for (const pid of names.filter(name => /^[1-9]\d*$/.test(name)).map(Number)) {
    const file = join(dir, String(pid));
    try {
      const noted = statSync(file).mtimeMs;
      // A process that started after the note has the number of a shell that ended.
      const reused = (table.get(pid)?.started ?? 0) > noted + 2000;
      if (used.has(pid) && !reused) found.add(pid);
      else if (reused || Date.now() - noted > 10_000) rmSync(file, { force: true });
    } catch { /* Another command removed it. */ }
  }
  return found;
}

/** Whether a process was started by the job's shells: it has their mark in its environment, it is in a session or group that
 *  one of them leads, or one of its parents is such a process. macOS hides the environment of its own programs (sleep, bash)
 *  and of Chrome, so the mark alone isn't enough. */
export function startedBy(table: Table, job: string, shells: Set<number>, session: (pid: number) => number) {
  const mark = new RegExp("(?:^|\\s)LOXOMI_SHELL=" + job.replace(/[^\w/-]/g, "") + "(?=[/\\s]|$)");
  const known = new Map<number, boolean>();
  return function own(pid: number): boolean {
    const row = pid > 1 ? table.get(pid) : undefined;
    if (!row) return false;
    let answer = known.get(pid);
    if (answer === undefined) {
      known.set(pid, false);
      answer = mark.test(row.env) || shells.has(row.group) || shells.has(session(pid)) || own(row.parent);
      known.set(pid, answer);
    }
    return answer;
  };
}

async function ps(...args: string[]) {
  const run = Bun.spawn(["/bin/ps", ...args], { env: { ...process.env, LC_ALL: "C" }, stdout: "pipe", stderr: "ignore" });
  const out = await new Response(run.stdout).text();
  if (await run.exited !== 0 || !out) throw new Error("no process list");
  return out.split("\n");
}
export async function processes(): Promise<Table> {
  // -E adds the environment after the command. The command alone shows where it begins.
  const [plain, full] = await Promise.all([ps("-axwwo", "pid=,ppid=,pgid=,lstart=,command="), ps("-axEwwo", "pid=,command=")]);
  const long = new Map(full.map(line => { const m = /^\s*(\d+) (.*)$/.exec(line); return [Number(m?.[1]), m?.[2] ?? ""] as const; }));
  return new Map(plain.flatMap(line => {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\w+\s+\w+\s+\d+\s+[\d:]+\s+\d+)\s+(.*)$/.exec(line);
    if (!m) return [];
    const pid = Number(m[1]), command = m[5]!, all = long.get(pid) ?? "";
    const name = command.split(" ")[0]!.split("/").at(-1)!;
    return [[pid, { pid, parent: Number(m[2]), group: Number(m[3]), started: Date.parse(m[4]!), name, env: all.startsWith(command) ? all.slice(command.length) : "" }] as const];
  }));
}

let library: { getsid(pid: number): number; sandbox_check(pid: number, operation: null, type: number): number } | undefined;
const system = () => library ??= dlopen("libSystem.B.dylib", {
  getsid: { args: ["i32"], returns: "i32" }, sandbox_check: { args: ["i32", "ptr", "i32"], returns: "i32" },
}).symbols as never;
/** The number of the shell or program that leads a process's session. It stays when that one ends. */
export const session = (pid: number) => system().getsid(pid);

const say = (text: string) => console.error(text);
function through(path: string, args: string[]): number {
  return Bun.spawnSync([path, ...args], { stdin: "inherit", stdout: "inherit", stderr: "inherit" }).exitCode ?? 1;
}
function ask(path: string, args: string[]) {
  const run = Bun.spawnSync([path, ...args], { stdin: "inherit", stdout: "pipe", stderr: "pipe" });
  return { code: run.exitCode, out: run.stdout.toString(), err: run.stderr.toString() };
}
/** Sends a signal to processes that a list named a moment ago. One that has ended since is no error. */
function send(signal: string, pids: number[]) {
  const err = ask("/bin/kill", ["-" + signal, ...pids.map(String)]).err.split("\n").filter(line => line && !/No such process/.test(line));
  if (err.length) say(err.join("\n"));
}
const left = (name: string, n: number) => {
  if (n) say(`${name}: ${n} other matching ${n === 1 ? "process was" : "processes were"} left alone, because this agent's job did not start ${n === 1 ? "it" : "them"}.`);
};

type Own = { table: Table; own: (pid: number) => boolean };

function kill(args: string[], { table, own }: Own): number {
  const rest = [...args], signal: string[] = [];
  if (/^-[sn]$/.test(rest[0] ?? "") && rest.length > 1) signal.push("-" + rest.splice(0, 2)[1]);
  else if (/^-\w/.test(rest[0] ?? "")) signal.push(rest.shift()!);
  if (rest[0] === "--") rest.shift();
  // Nothing to stop: a list of signals, a question whether a process is there, or a mistake that gets the usual answer.
  if (!rest.length || signal[0] === "-0" || /^-[lL]$/.test(signal[0] ?? "")) return through("/bin/kill", args);
  const refuse = (what: string) => { say(`kill: no signal was sent to ${what}, because this agent's job did not start it.`); return 1; };
  let code = 0;
  for (const word of rest) {
    const id = Number(word);
    if (!/^-?\d+$/.test(word)) { say(word.startsWith("%") ? `kill: ${word} works only without process numbers, as in kill ${word}.` : `kill: illegal process ID: ${word}`); code = 1; continue; }
    if (id === -1) { say("kill: no signal was sent, because -1 means every process of this user."); code = 1; continue; }
    if (id > 0) {
      // -1: there is no such process, which the system's kill then says.
      if (session(id) !== -1 && !own(id)) code = refuse(`${id} (${table.get(id)?.name ?? "unknown"})`);
      else code = through("/bin/kill", [...signal, String(id)]) || code;
      continue;
    }
    const group = id ? -id : table.get(process.pid)!.group;
    if ([...table.values()].some(row => row.group === group && !own(row.pid))) code = refuse("group " + group);
    else code = through("/bin/kill", [...signal, "--", String(-group)]) || code;
  }
  return code;
}

const SIGNALS = new Set([...Object.keys(constants.signals), "SIGINFO", "SIGEMT"].map(name => name.slice(3)));
function pkill(args: string[], { table, own }: Own): number {
  const rest = [...args], flags = new Set<string>(), options: string[] = [];
  const first = (rest[0] ?? "").slice(1).toUpperCase();
  const signal = rest[0]?.startsWith("-") && (/^\d+$/.test(first) || SIGNALS.has(first.replace(/^SIG/, ""))) ? rest.shift()!.slice(1) : "TERM";
  // As the system's pkill reads them: options end at the first pattern, so in `pkill -f x -n` the -n is a second pattern.
  while (rest[0]?.startsWith("-") && rest[0].length > 1) {
    const word = rest.shift()!;
    if (word === "--") break;
    for (let i = 1; i < word.length; i++) {
      const c = word[i]!;
      if ("FGPUgtu".includes(c)) { options.push("-" + c, word.slice(i + 1) || rest.shift() || ""); break; }
      if (!"Lafilnovx".includes(c)) { say(c === "I" ? "pkill: -I is not available in an agent's shell." : "pkill: illegal option -- " + c); return 2; }
      flags.add(c);
    }
  }
  const found = ask("/usr/bin/pgrep", [...[..."Lafivx"].filter(c => flags.has(c)).map(c => "-" + c), ...options, "--", ...rest]);
  if (found.code !== 0 && found.code !== 1) { say(found.err.trim().replaceAll("pgrep", "pkill")); return found.code ?? 3; }
  const all = found.out.split("\n").filter(Boolean).map(Number).filter(pid => pid !== process.pid && table.has(pid));
  let mine = all.filter(own);
  const others = all.length - mine.length;
  if (flags.has("n") || flags.has("o")) {
    mine.sort((a, b) => table.get(a)!.started - table.get(b)!.started || a - b);
    mine = flags.has("n") ? mine.slice(-1) : mine.slice(0, 1);
  }
  if (flags.has("l")) for (const pid of mine) console.log(`kill -${signal} ${pid}`);
  left("pkill", others);
  if (mine.length) send(signal, mine);
  return mine.length ? 0 : 1;
}

function killall(args: string[], { own }: Own): number {
  if (args.some(word => /^-(l|help)$/.test(word))) return through("/usr/bin/killall", args);
  if (args.includes("-I")) { say("killall: -I is not available in an agent's shell."); return 1; }
  // -s names each process and the signal, and sends nothing.
  const found = ask("/usr/bin/killall", ["-s", ...args]);
  const all = found.out.split("\n").flatMap(line => { const m = /^kill -(\w+) (\d+)$/.exec(line); return m && Number(m[2]) !== process.pid ? [{ signal: m[1]!, pid: Number(m[2]) }] : []; });
  if (!all.length) { if (found.err) say(found.err.trim()); return found.code || 1; }
  const mine = all.filter(({ pid }) => own(pid));
  if (args.some(word => /^-[dsv]+$/.test(word))) for (const { signal, pid } of mine) console.log(`kill -${signal} ${pid}`);
  left("killall", all.length - mine.length);
  if (mine.length && !args.some(word => /^-[dsv]*[ds][dsv]*$/.test(word))) send(mine[0]!.signal, mine.map(({ pid }) => pid));
  return mine.length ? 0 : 1;
}

if (import.meta.main) {
  const [name = "", ...args] = process.argv.slice(2), job = process.env.LOXOMI_JOB;
  const table = await processes().catch(() => undefined);
  if (!job) say(`${name}: no signal was sent, because LM can't tell which agent's job this is.`);
  else if (table) process.exit({ kill, pkill, killall }[name]!(args, { table, own: startedBy(table, job, shells(process.env.LOXOMI_SHELLS ?? "", table, session), session) }));
  // The sandbox of Codex or Claude Code hides the process list. It also refuses every signal to a process outside it.
  else if (system().sandbox_check(process.pid, null, 0)) process.exit(through(name === "kill" ? "/bin/kill" : "/usr/bin/" + name, args));
  else say(`${name}: no signal was sent, because the list of processes could not be read.`);
  process.exit(1);
}

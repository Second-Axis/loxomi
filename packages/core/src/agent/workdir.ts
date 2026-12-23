import { homedir } from "node:os";
import { dirname, isAbsolute, resolve } from "node:path";

/**
 * Where an agent's tool call worked (#178), so the conversation header can show the branch of the
 * checkout the agent is in, such as a `.worktrees/<name>` it made itself with bash. Only explicit
 * signals count: a shell command that moved into a directory with `cd`, or a file the call wrote.
 * Reads and searches never count. `moved`: the command changed the shell's directory, which Claude
 * Code keeps for its next command in the same run.
 */
export type Workdir = { dir: string; moved: boolean };

const SHELL = new Set(["Bash", "bash"]);
// Claude Code's file tools and LM's own.
const FILES = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit", "write", "edit"]);

/** The directory `tool` called with `input` worked in, resolved against `cwd`; undefined when it shows none. */
export function workdirOf(tool: string, input: unknown, cwd: string): Workdir | undefined {
  const o = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  if (SHELL.has(tool) && typeof o.command === "string") {
    const dir = cdTarget(o.command, cwd);
    return dir ? { dir, moved: true } : undefined;
  }
  if (FILES.has(tool)) {
    const file = [o.file_path, o.notebook_path, o.path].find((f): f is string => typeof f === "string" && f.length > 0);
    const path = file && expand(file);
    if (path) return { dir: dirname(resolve(cwd, path)), moved: false };
  }
  return undefined;
}

/**
 * The directory a shell command leaves its shell in after its top-level `cd`s, resolved against
 * `cwd`. Undefined when it has none, or when the target can't be known (`cd -`, an unexpanded
 * variable). A `cd` inside parentheses, a command substitution, a pipeline or a background job
 * runs in a subshell and leaves the shell where it was.
 */
export function cdTarget(command: string, cwd: string): string | undefined {
  let dir = cwd, moved = false;
  for (const words of segments(command)) {
    if (words[0] !== "cd") continue;
    const args = words.slice(1);
    while (args.length && args[0]!.startsWith("-") && args[0] !== "-") if (args.shift() === "--") break;
    if (args[0] === "-") return undefined;
    const target = args.length ? expand(args[0]!) : homedir();
    if (target === undefined) return undefined;
    dir = resolve(dir, target);
    moved = true;
  }
  return moved && isAbsolute(dir) ? dir : undefined;
}

// `~`, `~/x`, `$HOME/x` and `${HOME}/x`; undefined for any other expansion.
function expand(word: string): string | undefined {
  const home = /^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/.exec(word);
  const rest = home ? homedir() + word.slice(home[0].length) : word;
  return /[$`]/.test(rest) || rest.startsWith("~") ? undefined : rest;
}

// The simple commands that run in the shell itself, as words with quotes removed: split on `;`,
// newlines, `&&` and `||`, leaving out anything in parentheses, a pipeline, a background job or
// a here-document's body.
function segments(command: string): string[][] {
  const out: string[][] = [];
  let words: string[] = [], word = "", quoted = false, depth = 0, subshell = false;
  const heredocs: string[] = [];
  const endWord = () => {
    if (word || quoted) words.push(word);
    word = "";
    quoted = false;
  };
  const endSegment = () => {
    endWord();
    if (!subshell && depth === 0 && words.length) out.push(words);
    words = [];
    subshell = false;
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (c === "'") {
      const end = command.indexOf("'", i + 1);
      if (end < 0) return out;
      word += command.slice(i + 1, end);
      quoted = true;
      i = end;
    } else if (c === '"') {
      let j = i + 1;
      for (; j < command.length && command[j] !== '"'; j++) {
        if (command[j] === "\\" && '"\\$`'.includes(command[j + 1] ?? "")) j++;
        word += command[j];
      }
      if (j >= command.length) return out;
      quoted = true;
      i = j;
    } else if (c === "\\") {
      if (command[i + 1] !== "\n") word += command[i + 1] ?? "";
      i++;
    } else if (c === "#" && !word && !quoted) {
      const end = command.indexOf("\n", i);
      i = end < 0 ? command.length : end - 1;
    } else if (c === "<" && command[i + 1] === "<" && command[i + 2] !== "<") {
      // A here-document: its body starts on the next line and ends at the delimiter's own line.
      const m = /^<<-?[ \t]*(?:'([^']*)'|"([^"]*)"|\\?([^\s;&|<>()]+))/.exec(command.slice(i));
      if (!m) return out;
      heredocs.push(m[1] ?? m[2] ?? m[3]!);
      i += m[0].length - 1;
    } else if (c === " " || c === "\t") endWord();
    else if (c === "\n" && heredocs.length) {
      endSegment();
      let at = i + 1;
      for (const delimiter of heredocs.splice(0)) {
        for (;;) {
          const end = command.indexOf("\n", at);
          const line = command.slice(at, end < 0 ? undefined : end);
          at = end < 0 ? command.length : end + 1;
          if (line.replace(/^\t+/, "") === delimiter) break;
          if (end < 0) return out;
        }
      }
      i = at - 1;
    } else if (c === ";" || c === "\n") endSegment();
    else if (c === "&" && (word.endsWith(">") || word.endsWith("<") || command[i + 1] === ">")) word += c; // 2>&1, &>file
    else if ((c === "&" || c === "|") && command[i + 1] === c) {
      endSegment();
      i++;
    } else if (c === "|" || c === "&") {
      // Every side of a pipeline and a backgrounded command runs in a subshell.
      subshell = true;
      endSegment();
      subshell = c === "|";
    } else if (c === "(") {
      endWord();
      depth++;
    } else if (c === ")") {
      endSegment();
      depth = Math.max(0, depth - 1);
    } else word += c;
  }
  endSegment();
  return out;
}

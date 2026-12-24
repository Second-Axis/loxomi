import { existsSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { gitLayout, splitCommand, type GitLayout } from "@secondaxis/core";
import { words, workspacePath } from "./readOnlyShell";

type GitCommand = { confirm: boolean; remote: boolean; filters: Set<string> };

// Resolve HEAD in the checkout used by git -C. For an implicit destination
// only infer the current branch when no push mapping could redirect it.
function currentBranch(cwd: string, implicit: boolean) {
  const read = (args: string[]) => Bun.spawnSync(["git", ...args], {
    cwd, stdout: "pipe", stdin: "ignore", stderr: "ignore", timeout: 2000,
    env: { PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  });
  try {
    if (implicit && read(["config", "--local", "--get-regexp", "^(remote\\..*\\.(push|mirror)|push\\.default|include.*)$"]).exitCode !== 1)
      return;
    const result = read(["symbolic-ref", "--quiet", "HEAD"]);
    if (result.exitCode === 0) return result.stdout.toString().trim();
  } catch { /* unresolved ref */ }
}

function confirmPush(cwd: string, args: string[], changed: boolean) {
  let force = false, all = false, repo = false, literal = false;
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (literal || !arg.startsWith("-")) { positional.push(arg); continue; }
    if (arg === "--") { literal = true; continue; }
    if (arg === "--dry-run" || /^-[a-zA-Z]*n[a-zA-Z]*$/.test(arg)) return false;
    if (arg === "--mirror" || /^--force(?:-with-lease(?:=|$)|$)/.test(arg) || /^-[a-zA-Z]*f/.test(arg))
      force = true;
    if (/^--(?:all|branches|mirror|tags)$/.test(arg)) all = true;
    if (/^--repo(?:=|$)/.test(arg)) repo = true;
    if (["--repo", "--receive-pack", "--exec", "--push-option", "-o"].includes(arg)) i++;
  }
  if (!repo) positional.shift();
  const targets = positional.filter(ref => force || ref.startsWith("+"));
  if (!targets.length) {
    if (!force || (args.includes("--tags") && !args.includes("--mirror"))) return false;
    return all || changed || (currentBranch(cwd, true) ?? "refs/heads/main") === "refs/heads/main";
  }
  return targets.some(ref => {
    const destination = ref.replace(/^\+/, "").split(":").at(-1)!;
    if (destination === "HEAD") return changed || (currentBranch(cwd, false) ?? "refs/heads/main") === "refs/heads/main";
    return !destination || /^(?:refs\/)?(?:heads\/)?main$/.test(destination) || destination.includes("*");
  });
}

// These filters only consume the preceding Git output. No filenames,
// command substitution, arbitrary programs or output redirection.
function outputFilter([tool, ...args]: string[]) {
  if (tool === "grep") {
    while (args.length && /^-(?:[inEFHvwc]+|[ABC][0-9]+)$/.test(args[0]!)) args.shift();
    if (args[0] === "--") args.shift();
    return args.length === 1 && !args[0]!.startsWith("-");
  }
  if (tool === "head" || tool === "tail")
    return !args.length || /^(?:-n ?|-)[0-9]+$/.test(args.join(" "));
  return tool === "wc" && (!args.length || /^-[clmw]+$/.test(args.join(" ")));
}

type GitCall = { at: string; verb: string; args: string[]; first: boolean };

// Only Git, literal labels and output filters qualify. Scripts with other
// commands still go through normal review, without access to Git transport.
function gitCalls(roots: string[], command: string): { calls: GitCall[]; filters: Set<string> } | undefined {
  if (!command.trim() || /[\r\0]/.test(command)) return;
  const segments = splitCommand(command);
  const filters = new Set<string>();
  const directory = (base: string, path: string) => {
    const dir = resolve(base, path);
    return roots.some(root => workspacePath(root, dir)) ? dir : undefined;
  };
  const calls: GitCall[] = [];
  let cwd = roots[0]!;
  let rest = command.trim(), canPipe = false;
  for (const [i, part] of segments.entries()) {
    const pipe = i > 0 && rest.startsWith("|") && !rest.startsWith("||");
    if (i && !pipe && !rest.startsWith("&&")) return;
    if (i) rest = rest.slice(pipe ? 1 : 2).trimStart();
    if (!rest.startsWith(part)) return;
    rest = rest.slice(part.length).trimStart();
    // splitCommand preserves quoted newlines. Unquoted line breaks still
    // fail the connector check above. Keep the original command for execution.
    const argv = words(part.replaceAll("\n", " "));
    if (!argv?.length) return;
    if (pipe) {
      if (!canPipe || !outputFilter(argv)) return;
      filters.add(part);
      continue;
    }
    canPipe = false;
    if (argv[0] === "echo") continue;
    if (argv[0] === "cd" && argv.length === 2) {
      const dir = directory(cwd, argv[1]!);
      if (!dir) return;
      cwd = dir;
      continue;
    }
    if (!["git", "/usr/bin/git", "/opt/homebrew/bin/git", "/usr/local/bin/git"].includes(argv.shift()!)) return;
    let at = cwd;
    while (argv.length && argv[0]!.startsWith("-")) {
      const flag = argv.shift();
      if (flag === "-C" && argv.length) {
        const next = directory(at, argv.shift()!);
        if (!next) return;
        at = next;
      } else if (flag !== "--no-pager" && flag !== "--no-optional-locks" && flag !== "--literal-pathspecs") return;
    }
    const verb = argv.shift();
    if (!verb || !/^[a-z][a-z0-9-]*$/.test(verb)) return;
    calls.push({ at, verb, args: argv, first: !calls.length });
    canPipe = true;
  }
  return calls.length && !rest ? { calls, filters } : undefined;
}

export function factoryGit(root: string, command: string): GitCommand | undefined {
  const parsed = gitCalls([root], command);
  return parsed && {
    confirm: parsed.calls.some(({ at, verb, args, first }) => verb === "push" && confirmPush(at, args, !first)),
    remote: parsed.calls.some(({ verb }) => ["push", "pull", "fetch", "clone", "ls-remote"].includes(verb)),
    filters: parsed.filters,
  };
}

/** A Git command that talks to a remote, in work that a teammate started (task 858). */
export interface SharedGit {
  /** The command doesn't run, for this reason. */
  refused?: string;
  /** The owner is asked first: main or the default branch, a force push, a deleted branch, or a tag. */
  confirm: boolean;
  /** The command may use the owner's SSH agent, for exactly this repository. */
  repo?: GitLayout;
  /** Pipes that only filter Git's output. */
  filters: Set<string>;
}
export const PUSH_ALONE = "Run git push as a command of its own, to one of this project's remotes, such as: git -C .worktrees/<name> push origin HEAD. " +
  "Only git fetch, commands that read, and a pipe to tail, head, grep or wc can stand next to it. Nothing in this command ran.";
const PUSH = /^(?:\S*\/)?git(?:\s+(?:-[Cc]\s+\S+|--?[a-zA-Z]\S*))*\s+push(?:\s|$)/;
/** What may stand before a command: a bracket, a word of the shell, a variable, or a program that starts another one. */
const LEAD = /^(?:[({!]\s*|(?:if|then|else|elif|while|until|do|env|command|builtin|exec|time|nohup)\s+|[A-Za-z_]\w*=\S*\s+)+/;
const INSIDE = String.raw`\bgit\s[^\n;|&]*?\bpush(?=["'\s)\`]|$)`;
/** A push in the text of a shell or another program that runs commands, and one whose output the shell puts into the line. */
const WRAPPED = new RegExp(String.raw`^(?:\S*\/)?(?:(?:ba|z|da|k)?sh|eval|xargs|g?timeout|nice|caffeinate|sudo|arch|script)\s[^]*` + INSIDE);
const SUBSTITUTED = new RegExp(String.raw`(?:\$\(|<\(|\`)[^)\`]*` + INSIDE);
/** Whether a command that LM can't take apart holds a push that can be read in it. A script file isn't looked into. */
const holdsPush = (command: string) => SUBSTITUTED.test(command) || splitCommand(command).some(part => { const said = part.trim().replace(LEAD, ""); return PUSH.test(said) || WRAPPED.test(said); });
const ORDINARY_PUSH = /^(?:-[uqvn]+|--(?:set-upstream|quiet|verbose|dry-run|porcelain|progress|no-progress|atomic|no-verify))$/;
const ASKED_PUSH = /^(?:-[uqvnfd]+|--(?:force|force-with-lease(?:=\S+)?|force-if-includes|delete|tags|follow-tags|all|branches|mirror|prune))$/;
const FETCH = /^(?:-[pqvtf]+|--(?:prune|quiet|verbose|tags|no-tags|force|dry-run|all|progress|no-progress|unshallow|depth=\d+))$/;
/** Git calls that read, and run no program of the project's. Not status and diff: they start Git again in a repository
 *  inside the checkout, with that one's own settings. */
const READS = new Set(["log", "show", "rev-parse", "rev-list", "merge-base", "ls-files", "for-each-ref", "show-ref"]);
/** The checkout that Git uses in a folder of the project. Undefined for any repository but the project's own. */
function checkoutOf(root: string, at: string) {
  try { at = realpathSync(at); } catch { return; }
  const project = gitLayout(root);
  for (let dir = at; project; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) {
      const found = gitLayout(dir);
      return found?.common === project.common ? found : undefined;
    }
    if (dir === root || dir === dirname(dir)) return;
  }
}
const known = (at: string, ...args: string[]) => {
  const got = Bun.spawnSync(["git", ...args], { cwd: at, stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 2000,
    env: { PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" } });
  return got.exitCode === 0 ? got.stdout.toString().trim() : undefined;
};
const isRemote = (at: string, name: string) => /^[\w-][\w.-]*$/.test(name) && known(at, "config", "--local", "--get", "remote." + name + ".url") !== undefined;

/** Whether the owner is asked about this push. */
function asksForPush({ at, args }: GitCall): boolean {
  const [remote = "origin", ...names] = args.filter(arg => !arg.startsWith("-"));
  if (args.some(arg => arg.startsWith("-") && !ORDINARY_PUSH.test(arg))) return true;
  const initial = known(at, "symbolic-ref", "--quiet", "refs/remotes/" + remote + "/HEAD")?.replace("refs/remotes/" + remote + "/", "");
  const has = (ref: string) => known(at, "show-ref", "--verify", ref) !== undefined;
  return (names.length ? names : [currentBranch(at, true) ?? ""]).some(ref => {
    const [from = "", to = from, ...more] = ref.split(":");
    if (!from || !to || more.length || /[+*]/.test(ref)) return true;
    const target = to === "HEAD" ? currentBranch(at, false) : /^refs\//.test(to) ? to : /^heads\//.test(to) ? "refs/" + to
      // A bare name goes to the tag or the branch of that name.
      : /^(?:refs\/)?tags\//.test(from) || /^tags\//.test(to) || has("refs/tags/" + from) || has("refs/tags/" + to) ? undefined : "refs/heads/" + to;
    const branch = target?.match(/^refs\/heads\/(.+)$/)?.[1];
    return !branch || ["main", "master", initial].includes(branch);
  });
}

/** Undefined for a command without a push or a fetch, and for one that LM can't read. The latter gets no key either. */
export function sharedGit(root: string, command: string): SharedGit | undefined {
  // Joining the two outputs changes nothing here.
  const read = command.replace(/ 2>&1(?=\s|$)/g, ""), real = realpathSync(root), parsed = gitCalls([root, real], read);
  // The path to the project may go through a link.
  root = real;
  const calls = parsed?.calls ?? [], repo = calls[0] && checkoutOf(root, calls[0].at);
  const pushes = parsed ? calls.some(({ verb }) => verb === "push")
    : holdsPush(read);
  if (!pushes && !calls.some(({ verb }) => verb === "fetch")) return;
  // With the key in reach, Git may run no hook, filter or helper that the job can change. So it comes only with commands
  // that need none, to a remote that the project's own settings name.
  const lends = !!repo && calls.every(({ at, verb, args }) => {
    if (checkoutOf(root, at)?.admin !== repo.admin) return false;
    if (READS.has(verb)) return true;
    const remote = args.find(arg => !arg.startsWith("-")) ?? "origin", options = args.filter(arg => arg.startsWith("-"));
    return isRemote(at, remote) && (verb === "push" ? options.every(arg => ORDINARY_PUSH.test(arg) || ASKED_PUSH.test(arg))
      : verb === "fetch" && options.every(arg => FETCH.test(arg)));
  });
  if (lends) return { confirm: calls.some(call => call.verb === "push" && asksForPush(call)), repo, filters: parsed!.filters };
  return pushes ? { refused: PUSH_ALONE, confirm: false, filters: new Set() } : undefined;
}

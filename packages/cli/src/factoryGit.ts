import { resolve } from "node:path";
import { splitCommand } from "@secondaxis/core";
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

// Only Git, literal labels and output filters qualify. Scripts with other
// commands still go through normal review, without access to Git transport.
export function factoryGit(root: string, command: string): GitCommand | undefined {
  if (!command.trim() || /[\r\0]/.test(command)) return;
  const segments = splitCommand(command);
  const filters = new Set<string>();
  const directory = (base: string, path: string) => {
    const dir = resolve(base, path);
    return workspacePath(root, dir) ? dir : undefined;
  };
  let cwd = root, count = 0, confirm = false, remote = false;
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
    if (verb === "push") confirm ||= confirmPush(at, argv, count > 0);
    if (["push", "pull", "fetch", "clone", "ls-remote"].includes(verb)) remote = true;
    canPipe = true;
    count++;
  }
  return count && !rest ? { confirm, remote, filters } : undefined;
}

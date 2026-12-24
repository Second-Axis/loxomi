// A small grammar for routine workspace inspection. Unknown programs and
// shell syntax remain subject to approval. Never classify by executable alone.
import { lstatSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { splitCommand } from "@secondaxis/core";

type Decision = "allow" | "ask" | "deny";

export function workspacePath(root: string, value: string): string | undefined {
  if (!value || value.includes("\0") || value.split("/").includes("..")) return;
  const path = relative(root, resolve(root, value));
  if (path === ".." || path.startsWith(".." + sep)) return;
  let current = root;
  for (const part of path.split(sep)) {
    current = join(current, part);
    try {
      if (lstatSync(current).isSymbolicLink()) return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") break;
      return;
    }
  }
  return path || ".";
}

export const protectedPath = /(?:^|\/)(?:\.env(?:\.|$)|\.(?:git|loxomi|secondaxis|codex|claude|sah|ssh|aws|gnupg|npmrc|netrc)(?:\/|$))/i;
/** What stays closed in work that a teammate started: the rest of the project is open to it (task 858). */
export const gitPath = /(?:^|\/)\.git(?:\/|$)/i;
/** Settings there start programs or change what an agent is told, for whoever works in the project next. A linked worktree
 *  holds its own, as Git checked them out. */
export const setupPath = /^(?!\.worktrees\/[^/]+\/)(?:.*\/)?\.(?:git|loxomi|secondaxis|codex|claude|sah|ssh|aws|gnupg|npmrc|netrc)(?:\/|$)|(?:^|\/)\.git(?:\/|$)/i;
const basic = /^(?:pwd|test -w \.|git (?:status(?: --short(?: --branch)?|-s|-sb)?|log -1 --oneline|diff(?: --stat| --name-only)?|branch --show-current|rev-parse --show-toplevel|ls-files))$/;

// Only literal words or whole quoted arguments. No expansion,
// redirection, command substitution, globbing, or concatenated fragments.
export function words(command: string): string[] | undefined {
  const tokens: string[] = [];
  const word = /(?:'([^'\r\n\\]*)'|"([^"$\x60\r\n\\]*)"|([A-Za-z0-9_./:+,=@%-][A-Za-z0-9_./:+,=@%~^-]*))(?: +|$)/gy;
  let offset = 0;
  while (offset < command.length) {
    const match = word.exec(command);
    if (!match) return;
    tokens.push(match[1] ?? match[2] ?? match[3]!);
    offset = word.lastIndex;
  }
  return tokens;
}

/** Undefined means the command is outside the read grammar. A recognized
 *  reader with an unsafe argument must still ask, even with a prefix rule. */
export function inspectRead(
  root: string,
  command: string,
  check: (tool: "ls" | "read", path: string) => Decision = () => "allow",
  closed = protectedPath,
): Decision | undefined {
  if (basic.test(command)) return "allow";
  const search = /^git grep(?: -[nEFiHivcw]+)? '(?!-)[^'\r\n]+' -- ([a-zA-Z0-9_./{}, -]+)$/.exec(command);
  if (search && !command.includes("\\'")) {
    const files: string[] = [];
    for (const path of search[1]!.split(/ +/)) {
      if (!/^[a-zA-Z0-9_./-]+$/.test(path)) {
        const group = /^([a-zA-Z0-9_./-]*)\{([a-zA-Z0-9_-]+(?:,[a-zA-Z0-9_-]+)+)\}([a-zA-Z0-9_.-]*)$/.exec(path);
        if (!group) return;
        for (const name of group[2]!.split(",")) files.push(group[1] + name + group[3]);
      } else files.push(path);
    }
    return inspectFiles(root, "read", files, check, closed);
  }
  const args = words(command);
  if (!args) return;
  const tool = args.shift();
  switch (tool) {
    case "ls":
      if (/^-[alhA1]+$/.test(args[0] ?? "")) args.shift();
      if (!args.length) args.push(".");
      break;
    case "cat":
      if (args[0] === "-n") args.shift();
      break;
    case "head":
    case "tail":
      if (args[0] === "-n" && /^\d+$/.test(args[1] ?? "")) args.splice(0, 2);
      else if (/^-n?\d+$/.test(args[0] ?? "")) args.shift();
      break;
    case "wc":
      if (/^-[clmw]+$/.test(args[0] ?? "")) args.shift();
      break;
    case "grep":
      if (/^-[nEFiHivcw]+$/.test(args[0] ?? "")) args.shift();
      if (!args.length || args[0]!.startsWith("-")) return "ask";
      args.shift();
      break;
    case "sed":
      if (args.shift() !== "-n" || !/^\d+(?:,\d+)?p(?:;\d+(?:,\d+)?p)*$/.test(args.shift() ?? "")) return "ask";
      break;
    default:
      return;
  }
  return inspectFiles(root, tool === "ls" ? "ls" : "read", args, check, closed);
}

function inspectFiles(
  root: string, tool: "read" | "ls", args: string[],
  check: (tool: "ls" | "read", path: string) => Decision, closed: RegExp,
): Decision {
  let result: Decision = "allow";
  for (const arg of args) {
    if (!arg || arg.startsWith("-")) return "ask";
    const path = workspacePath(root, arg);
    if (!path) return "ask";
    if (closed.test(path)) return "deny";
    try {
      const stat = lstatSync(resolve(root, path));
      if (!stat.isFile() && !(tool === "ls" && stat.isDirectory())) return "ask";
    } catch {
      return "ask";
    }
    const decision = check(tool, path);
    if (decision === "deny") return "deny";
    if (decision === "ask") result = "ask";
  }
  return result;
}

/** A policy may allow a simple command outside the read grammar, but
 *  shell evaluation and sensitive paths always require a separate check. */
export function shellLimit(root: string, command: string, factoryGit = false, closed = protectedPath): Decision {
  const parts = splitCommand(command);
  if (!parts.length) return "ask";
  let result: Decision = /[\r\n]/.test(command) ? "ask" : "allow";
  for (const part of parts) {
    if (!factoryGit && /^git\s+push\b.*(?:--force\b|\s-f\b)/.test(part)) return "deny";
    const read = inspectRead(root, part, undefined, closed);
    if (read === "deny") return "deny";
    if (read === "ask" || (!read && !/^[a-zA-Z0-9_./~:@%+,= -]+$/.test(part))) result = "ask";
  }
  return result;
}

// Commands that publish, push, deploy or send data off the machine. A
// development sandbox can reach HTTPS hosts, so these always go to the owner
// even though installs, builds, tests and loopback servers run directly.
// An enabled local AWS profile affects only AWS segments.
const PUBLISHING: RegExp[] = [
  /^git (push|send-email|svn dcommit|remote (add|set-url))\b/,
  /^(npm|pnpm|yarn|bun) (publish|unpublish|deprecate|dist-tag|owner|access|team|token|adduser|login|logout|star|hook)\b/,
  /^(npm|pnpm|yarn|bun) (run )?(deploy|publish|release)(\b|:)/,
  /^(yarn npm (publish|login|tag)|bun pm publish)\b/,
  /^(cargo (publish|yank|owner|login)|twine upload|(poetry|flit|hatch|uv) publish|gem (push|yank|owner)|mvn deploy|gradlew? publish\w*)\b/,
  /^((dotnet )?nuget push|pod trunk push|(docker|podman) (push|login)|helm (push|install|upgrade|uninstall))\b/,
  /^gh (release|gist|secret|api|workflow run|run rerun|(pr|issue) (create|merge|close|comment|review|edit|reopen)|repo (create|delete|edit|fork|rename))\b/,
  /^glab (mr|release|api|repo|issue)\b/,
  /^(vercel|netlify|heroku|surge|railway|flyctl|fly|wrangler|gcloud|gsutil|az|firebase|eas|serverless|sls|cdk|pulumi)\b/,
  /^terraform (apply|destroy|import)\b/,
  /^kubectl (apply|create|delete|patch|replace|scale|rollout|set|edit)\b/,
  /^(ssh|scp|sftp|nc|ncat|telnet)\b/, /^rsync\b.*\s[^\s/]+:/,
  /^curl\b.*\s(-d|--data\S*|-F|--form\S*|-T|--upload-file|-X ?(POST|PUT|PATCH|DELETE)|--request (POST|PUT|PATCH|DELETE))\b/,
  /^wget\b.*\s--(post|body|method)/,
];

// A local API can use POST for queries. Identify the actual destination,
// ignoring headers and bodies that may themselves contain URLs. Keep
// redirects, proxy overrides and ambiguous destinations on the usual path.
// Output, timing and formatting options only change what curl prints or
// writes inside the sandbox. Redirects (-L), proxies (-x), host remapping
// (--resolve, --connect-to), config files (-K), sockets and any other
// option still fall through to the usual path.
const LOOPBACK_FLAGS = /^(?:-[sSfkiIvGN#]+|--(?:silent|show-error|fail|fail-with-body|include|insecure|verbose|get|compressed|no-buffer|no-progress-meter|progress-bar|http1\.1|http2))$/;
const LOOPBACK_VALUE_FLAGS = /^(?:-[HdmXwoAeD]|--(?:header|data(?:-ascii|-binary|-raw|-urlencode)?|json|max-time|connect-timeout|request|write-out|output|user-agent|referer|dump-header|retry|retry-delay|retry-max-time))$/;
const LOOPBACK_URL = /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i;
function loopbackCurl(command: string) {
  if (!command.startsWith("curl ")) return false;
  const args = command.match(/(?:[^\s'"\\]|\\.|'[^']*'|"(?:\\.|[^"\\])*")+/g) ?? [];
  let local = false;
  const target = (arg: string) => {
    const url = arg.replace(/^(['"])(.*)\1$/, "$2");
    if (local || !LOOPBACK_URL.test(url)) return false;
    return (local = true);
  };
  for (let i = 1; i < args.length; i++) {
    const arg = args[i]!;
    if (LOOPBACK_FLAGS.test(arg)) continue;
    if (arg === "--url") {
      if (!target(args[++i] ?? "")) return false;
      continue;
    }
    if (LOOPBACK_VALUE_FLAGS.test(arg)) {
      i++;
      continue;
    }
    // Attached values: -XPOST, -m5, -w%{http_code}, -o/dev/null.
    if (/^-[XmwoA].+/.test(arg)) continue;
    if (!target(arg)) return false;
  }
  return local;
}

/** Whether one shell segment publishes or deploys. Conservative by design. */
export function publishes(segment: string, localAws = false, factoryWork = false): boolean {
  let s = segment.trim().replace(/\s+/g, " ");
  // Look through assignments, wrappers and package runners.
  for (let previous = ""; previous !== s;) {
    previous = s;
    s = s.replace(/^([A-Za-z_][A-Za-z0-9_]*=\S* )+/, "")
      .replace(/^(env|command|exec|sudo|time|nohup) /, "")
      .replace(/^(npx|bunx|pnpx|pnpm (dlx|exec)|yarn (dlx|exec)|npm exec( --)?|bun x)( -\S+)* /, "")
      .replace(/^\S*\//, "");
  }
  if (factoryWork && loopbackCurl(s)) return false;
  return (!localAws && /^aws\b/.test(s)) || PUBLISHING.some((pattern) => pattern.test(s));
}

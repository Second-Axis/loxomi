import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { Principal } from "../types";
import { gitIdentity, gitLayout, linkedCheckouts, registeredAdmins, type GitLayout } from "./gitSandbox";

export type SandboxMode = "read-only" | "workspace-write";
/**
 * "development" gives project work general outbound internet access (any
 * host and port over IP), name resolution, TLS verification with the system
 * trust store and local servers. Bind servers explicitly to loopback.
 * The localhost rule can permit wildcard binds on macOS. The shell
 * receives a temporary HOME and no general local Unix socket access.
 */
export type SandboxNetwork = "none" | "development";
export interface PathRestriction {
  path: string;
  access: "read" | "write";
  /** Restricted globs are passed as data, never as profile source. */
  glob?: boolean;
}

export interface ShellSandbox {
  readonly mode: SandboxMode;
  readonly network: SandboxNetwork;
  launch(root: string, command: string, requester?: Principal): {
    argv: string[];
    env: Record<string, string>;
    dispose(): void;
  };
}

const launcher = "/usr/bin/sandbox-exec";
export const hasLocalSandbox = process.platform === "darwin" && existsSync(launcher);

// Seatbelt profiles are programs. Never interpolate paths or command text into
// them. Each path is a sandbox-exec parameter, the script is a bash argument.
const profile = String.raw`(version 1)
(deny default)
(allow process-fork process-exec)
(allow signal (target same-sandbox))
(allow sysctl-read)
(allow mach-lookup
  (global-name "com.apple.system.logger")
  (global-name "com.apple.system.opendirectoryd.libinfo")
  (global-name "com.apple.system.notification_center"))
(allow file-read-metadata)
; libSystem opens the root directory during startup. This is a literal,
; so the rule does not grant access to files under it.
(allow file-read-data (literal "/"))
(allow file-read* file-map-executable
  (subpath "/System") (subpath "/bin") (subpath "/sbin")
  (subpath "/usr/bin") (subpath "/usr/sbin") (subpath "/usr/lib")
  (subpath "/usr/share") (subpath "/usr/libexec")
  (subpath "/Library/Developer") (subpath "/Applications/Xcode.app")
  (subpath "/opt/homebrew/Cellar") (subpath "/opt/homebrew/bin")
  (subpath "/opt/homebrew/lib") (subpath "/opt/homebrew/opt")
  (subpath "/usr/local/Cellar") (subpath "/usr/local/bin")
  (subpath "/usr/local/lib") (subpath "/usr/local/opt")
  (literal "/private/etc/localtime") (literal "/private/etc/hosts")
  (literal "/private/etc/passwd") (literal "/dev/random") (literal "/dev/urandom")
  (literal (param "BUN")) (subpath (param "ROOT")))
(allow file-read* file-write* (literal "/dev/null") (subpath (param "TEMP")))
`;

// General outbound internet over IP (any host, any port, TCP and UDP), DNS
// through the system resolver, the system TLS trust services and listeners
// using the platform localhost filter. It can include more than loopback.
// Outbound Unix-domain sockets
// stay closed except the resolver, so the Docker socket, ssh-agent and other
// local daemons are unreachable. The extra read-only paths are resolver and
// TLS configuration (Apple silicon and Intel Homebrew), never credentials.
// The base profile already covers both Homebrew toolchain prefixes.
export const developmentNetwork = String.raw`
(allow system-socket)
(allow network-outbound (remote ip "*:*"))
(allow network-outbound (literal "/private/var/run/mDNSResponder"))
(allow network-bind network-inbound (local ip "localhost:*"))
(allow network-outbound (remote ip "localhost:*"))
(allow mach-lookup
  (global-name "com.apple.dnssd.service")
  (global-name "com.apple.SystemConfiguration.configd")
  (global-name "com.apple.SystemConfiguration.DNSConfiguration")
  (global-name "com.apple.trustd")
  (global-name "com.apple.trustd.agent")
  (global-name "com.apple.SecurityServer")
  (global-name "com.apple.ocspd"))
(allow file-read*
  (literal "/private/etc/resolv.conf") (literal "/private/var/run/resolv.conf")
  (literal "/private/etc/services") (literal "/private/etc/protocols")
  (subpath "/private/etc/ssl") (subpath "/Library/Keychains")
  (subpath "/private/var/db/mds/system")
  (subpath "/opt/homebrew/etc/openssl@3") (subpath "/opt/homebrew/etc/ca-certificates")
  (subpath "/opt/homebrew/share/ca-certificates")
  (subpath "/usr/local/etc/openssl@3") (subpath "/usr/local/etc/ca-certificates")
  (subpath "/usr/local/share/ca-certificates"))
; The macOS installer symlinks /usr/local/bin/aws here. PyInstaller
; reopens its own executable, even for --version with no AWS profile.
(allow file-read* file-map-executable (subpath "/usr/local/aws-cli"))
`;

const protections = String.raw`
(deny file-read* file-write* file-map-executable (regex (param "PRIVATE")))
(deny file-read* file-write* file-map-executable (regex (param "GIT_PRIVATE")))
; Report missing configuration to tools which probe for optional config.
(deny file-read* (with errno ENOENT) (regex (param "CONFIG")))
`;

// Work that a teammate started reads the whole project. Folders such as .claude and .secondaxis start programs for whoever
// works in the project next, so it changes them only in linked worktrees, where Git has to check them out.
const sharedProtections = String.raw`
(deny file-write* (require-all (regex (param "SETUP")) (require-not (regex (param "SETUP_OF_WORK")))))
(deny file-write* (regex (param "GIT_SETTINGS")))
` + protections.replace(/^.*"PRIVATE".*\n/m, "");

function escapePath(path: string): string {
  return path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// A single star may span directories here. Overmatching narrows access.
function pathFilter(root: string, pattern: string): string {
  return "^" + escapePath(root) + "/" + pattern.split(/\*\*\//).map((part) =>
    part.split(/\*+/).map((word) => word.split("?").map(escapePath).join(".")).join(".*")
  ).join("(.*/)?") + "(/|$)";
}

// Seatbelt may match paths case-insensitively. An uppercase wildcard
// would allow unrelated filenames, so list Git's operation files.
const state = "HEAD|ORIG_HEAD|FETCH_HEAD|CHERRY_PICK_HEAD|REVERT_HEAD|REBASE_HEAD|AUTO_MERGE|" +
    "COMMIT_EDITMSG|SQUASH_MSG|MERGE_HEAD|MERGE_MODE|MERGE_MSG|MERGE_RR|MERGE_AUTOSTASH|" +
    "BISECT_START|BISECT_LOG|BISECT_NAMES|BISECT_TERMS|BISECT_EXPECTED_REV|BISECT_ANCESTORS_OK|BISECT_RUN";
/** Git updates directories, lock files and operation state by atomic rename.
 * Authorize the storage layout, independent of shell quoting or which tool
 * invoked Git. In a linked checkout the primary index and HEAD are separate. */
export function gitWriteFilter({ common, admin }: GitLayout): string {
  const shared = "(objects|refs|logs/refs|reftable|rr-cache)(/|$)|logs$|" +
    "(packed-refs|shallow|gc[.]log|info/refs)([.]lock)?$";
  const local = "(logs|refs|rebase-apply|rebase-merge|sequencer)(/|$)|" +
    "(" + state + "|index|next-index-[0-9]+|sharedindex[.][a-f0-9]+)([.]lock)?$";
  const registrations = common === admin ? "|worktrees(/|$)" : "";
  return "^(" + escapePath(common) + "/(" + shared + registrations + ")|" +
    escapePath(admin) + "/(" + local + "))";
}

interface WorktreeAccess {
  owner: string;
  restrictions: (root: string) => PathRestriction[];
  awsProfile?: (requester?: Principal) => boolean;
  worktreeState?: (requester?: Principal) => boolean;
  /** `repo`: Git uses exactly this repository, whatever a file in the command's folder says. */
  git?: (command: string, requester?: Principal) => { remote: boolean; repo?: GitLayout } | undefined;
  /** Ports of this computer where LM answers people: its pages, its hosts and its relay. Read at each launch.
   *  No shell may connect to them, or an agent could ask the owner's page to approve its own step (task 504). */
  closedPorts?: () => number[];
  /** Work that a teammate started (task 858). It gets the whole project, with the files that Git ignores, and nothing
   *  else of the owner's. Git's settings and hooks stay closed for writing, also to a direct Git command. */
  shared?: boolean;
}

/** Git settings that carry a login, such as an address with a token in it. */
const LOGIN = /:\/\/(?!git@)[^/\s@]+@|extraheader|password|token/i;
function holdsLogin(repo: GitLayout) {
  try { return LOGIN.test(readFileSync(join(repo.common, "config"), "utf8")); } catch { return true; }
}
/** More settings for one Git command, on top of those that the environment already has. */
function gitSettings(env: Record<string, string>, more: [string, string][]): Record<string, string> {
  const from = Number(env.GIT_CONFIG_COUNT ?? 0);
  return { ...env, ...Object.fromEntries(more.flatMap(([key, value], i) => [["GIT_CONFIG_KEY_" + (from + i), key], ["GIT_CONFIG_VALUE_" + (from + i), value]])),
    GIT_CONFIG_COUNT: String(from + more.length) };
}

/** Host CA settings the owner configured, passed only when they point at
 * readable files outside protected locations. */
const caVariables = ["SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE"] as const;
export function trustedCaPaths(home: string): Record<string, string> {
  const found: Record<string, string> = {};
  for (const name of caVariables) {
    const value = process.env[name];
    if (!value || !value.startsWith("/") || !existsSync(value)) continue;
    let path: string;
    try { path = realpathSync(value); } catch { continue; }
    // Never open the real HOME's dot-directories or anything credential-like.
    if (path === home || (path.startsWith(home + sep) && /\/[.]/.test(path.slice(home.length)))) continue;
    if (/(^|\/)([.]env|[.]ssh|[.]aws|[.]netrc|[.]npmrc|id_[a-z0-9]+)(\/|$)/i.test(path)) continue;
    found[name] = path;
  }
  return found;
}

export function localSandbox(
  mode: SandboxMode, restrictions: PathRestriction[] = [], worktrees?: WorktreeAccess,
  network: SandboxNetwork = "none",
): ShellSandbox | undefined {
  if (!hasLocalSandbox) return;
  // Network for development only accompanies a writable project.
  const online = network === "development" && mode === "workspace-write";
  let cachedIdentity: { root: string; env: Record<string, string> } | undefined;
  return {
    mode,
    network: online ? "development" : "none",
    launch(root, command, requester) {
      const cwd = realpathSync(root);
      const home = realpathSync(homedir());
      if (cwd === sep || cwd === home || home.startsWith(cwd + sep))
        throw new Error("Select a project directory to run sandboxed commands");
      const repo = gitLayout(cwd);
      const writable = mode === "workspace-write";
      const shared = !!worktrees?.shared;
      const direct = writable ? worktrees?.git?.(command, requester) : undefined;
      // What a direct Git command may write beyond any other command.
      const git = shared ? undefined : direct;
      const admins = repo && writable ? registeredAdmins(repo) : [];
      const siblings = repo && writable && worktrees && (shared || (requester?.kind === "user" && requester.id === worktrees.owner))
        ? linkedCheckouts(repo, admins) : [];
      const bun = realpathSync(process.execPath);
      // Scope name protections to descendants. A stream can itself live in
      // ~/.secondaxis/worktrees or ~/.codex/worktrees.
      const roots = [cwd, ...siblings];
      const prefix = "^(" + roots.map(escapePath).join("|") + ")/(.*/)?[.]";
      const metadata = "(" + prefix + "git" + (repo ? "|^" + escapePath(repo.common) : "") + ")";
      // A factory Git invocation needs the repository's config, new .git
      // marker files and existing in-workspace worktree indexes. Keep the
      // normal restrictions for every other command and external checkout.
      const readsConfig = !!git || (shared && !!repo && (direct?.remote === true || !holdsLogin(repo)));
      const privateConfig = readsConfig ? "" : "config([.]worktree)?([.]lock)?|";
      const setup = "secondaxis|sah|loxomi|claude|codex|ssh|aws|gnupg|npmrc|netrc)(/|$)";
      const params = [
        "-D", "ROOT=" + cwd, "-D", "BUN=" + bun,
        "-D", "GIT=" + metadata + "(/|$)",
        "-D", "CONFIG=" + (readsConfig ? "^$" : metadata + "/(worktrees/[^/]+/)?config([.]worktree)?$"),
        "-D", "GIT_PRIVATE=" + metadata +
          "/(worktrees/[^/]+/|modules/.*/)?(" + privateConfig + "hooks|credentials|objects/info/alternates)(/|$)",
        "-D", "PRIVATE=" + prefix + "(env([.][^/]*)?|" + setup,
      ];
      let rules = profile;
      if (shared) {
        // bun drops its whole environment if it can't list the folders above its own. That shows their names, no contents.
        for (let above = dirname(cwd), i = 0; above !== sep; above = dirname(above), i++) {
          params.push("-D", "ABOVE" + i + "=" + above);
          rules += '(allow file-read-data (literal (param "ABOVE' + i + '")))\n';
        }
        params.push("-D", "SETUP=" + prefix + "(" + setup, "-D", "SETUP_OF_WORK=^" + escapePath(cwd) + "/[.]worktrees/[^/]+/(.*/)?[.](" + setup,
          "-D", "GIT_SETTINGS=" + metadata + "/(worktrees/[^/]+/|modules/.*/)?config([.]worktree)?([.]lock)?$");
      }
      const ca = online ? trustedCaPaths(home) : {};
      if (online) {
        rules += developmentNetwork;
        // "*" and not "localhost": one rule for every way to write this computer's address.
        const closed = [...new Set(worktrees?.closedPorts?.() ?? [])].filter(port => Number.isInteger(port) && port > 0 && port < 65536);
        if (closed.length) rules += "(deny network-outbound " + closed.map(port => `(remote ip "*:${port}")`).join(" ") + ")\n";
        for (const [i, path] of Object.values(ca).entries()) {
          params.push("-D", "CA" + i + "=" + path);
          rules += '(allow file-read* (subpath (param "CA' + i + '")))\n';
        }
      }
      if (writable) rules += '(allow file-write* (subpath (param "ROOT")))\n';
      for (const [i, sibling] of siblings.entries()) {
        params.push("-D", "LINKED" + i + "=" + sibling);
        rules += '(allow file-read* (subpath (param "LINKED' + i + '")))\n';
      }
      if (repo && repo.common !== repo.admin) {
        params.push("-D", "COMMON=" + repo.common);
        rules += '(allow file-read* (subpath (param "COMMON")))\n';
      }
      if (!git) rules += '(deny file-write* (regex (param "GIT")))\n';
      if (repo && writable) {
        params.push("-D", "GIT_STATE=" + gitWriteFilter(repo));
        rules += '(allow file-write* (regex (param "GIT_STATE")))\n';
        // A build or test script can invoke Git too. Registered checkouts
        // beneath this workspace need the same index and HEAD access as the
        // primary one. Keep config and remote transport tied to direct Git.
        const linked = !git && repo.common === repo.admin && worktrees?.worktreeState?.(requester);
        if (linked) {
          // Git creates a plain .git pointer in a new checkout. Grant creation
          // by location, independent of how a shell invokes Git. Existing
          // pointers remain protected against writes by arbitrary scripts.
          params.push("-D", "MARKER=^" + escapePath(cwd) + "/[.]worktrees/[^/]+/[.]git$");
          // Work that a teammate started gets no wider rule for direct Git, so it removes a checkout's pointer with this one.
          rules += "(allow file-write-create " + (shared ? "file-write-unlink " : "") + '(regex (param "MARKER")))\n';
        }
        const local = git || linked ? new Set(linkedCheckouts(repo, admins).filter(path => path.startsWith(cwd + sep))
          .map(path => gitLayout(path)?.admin)) : undefined;
        for (const [i, admin] of admins.entries()) {
          if (local?.has(admin)) continue;
          params.push("-D", "OTHER_ADMIN" + i + "=" + admin);
          rules += '(deny file-write* (subpath (param "OTHER_ADMIN' + i + '")))\n';
        }
        if (cachedIdentity?.root !== cwd) cachedIdentity = { root: cwd, env: gitIdentity(cwd) };
      }
      // Deny changes to the root directory itself. Seatbelt also checks
      // file-write-data on the directory for access(".", W_OK). Let that
      // probe match the ability to create children, before applying limits.
      rules += '(deny file-write* (literal (param "ROOT")))\n';
      if (writable && !restrictions.some(({ path }) => resolve(cwd, path) === cwd))
        rules += '(allow file-write-data (literal (param "ROOT")))\n';
      rules += shared ? sharedProtections : protections;
      let limit = 0;
      for (const base of roots) {
        const limits = base === cwd ? restrictions : worktrees!.restrictions(base);
        for (const entry of limits) {
          const name = "LIMIT" + limit++;
          const path = resolve(base, entry.path);
          if (path !== base && !path.startsWith(base + sep)) throw new Error("Invalid sandbox path restriction");
          const filter = entry.glob ? "regex" : "subpath";
          params.push("-D", name + "=" + (entry.glob ? pathFilter(base, entry.path) : path));
          const ops = entry.access === "read" ? "file-read* file-map-executable file-write*" : "file-write*";
          rules += '(deny ' + ops + ' (' + filter + ' (param "' + name + '")))\n';
        }
      }
      // Use an existing SSH agent for Git transport. Never expose the
      // developer's SSH keys, SSH config or socket to ordinary shell calls.
      const transport: Record<string, string> = {};
      let identity = repo && writable ? cachedIdentity?.env ?? {} : {};
      // Git's settings are closed, so a new branch can't be set to follow another one. Git would fail over that, and a
      // plain push goes to the branch of the same name.
      if (shared && repo && writable) identity = gitSettings(identity, [["branch.autoSetupMerge", "false"], ["push.default", "current"]]);
      const socket = process.env.SSH_AUTH_SOCK;
      const known = join(home, ".ssh", "known_hosts");
      if (online && direct?.remote && socket && existsSync(socket) && existsSync(known) && !known.includes("'")) {
        const agentPath = join(realpathSync(dirname(socket)), basename(socket));
        params.push("-D", "AGENT=" + agentPath, "-D", "KNOWN=" + known);
        rules += '(allow network-outbound (literal (param "AGENT")))\n(allow file-read* (literal (param "KNOWN")))\n';
        transport.SSH_AUTH_SOCK = agentPath;
        transport.GIT_SSH_COMMAND = "/usr/bin/ssh -F /dev/null -o BatchMode=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile='" + known + "'";
        // While a teammate's work has the owner's agent, Git runs no program from the project.
        if (shared) identity = gitSettings(identity, [["core.hooksPath", "/dev/null"], ["core.fsmonitor", "false"], ["credential.helper", ""],
          ["fetch.recurseSubmodules", "false"], ["push.recurseSubmodules", "no"]]);
        if (direct.repo) Object.assign(transport, { GIT_DIR: direct.repo.admin, GIT_COMMON_DIR: direct.repo.common });
      }
      const aws = online && worktrees?.awsProfile?.(requester);
      if (aws) {
        // Keep the host profile read-only. The command inherits neither
        // the host environment nor its other home-directory files.
        for (const [i, file] of ["config", "credentials", "sso/cache", "cli/cache"].entries()) {
          params.push("-D", "AWS" + i + "=" + join(home, ".aws", file));
          rules += '(allow file-read* (subpath (param "AWS' + i + '")))\n';
        }
      }
      const temp = mkdtempSync(join(realpathSync(tmpdir()), "loxomi-shell-"));
      // AWS resolves profiles and SSO caches relative to HOME. Link the
      // directory without copying secrets or changing other tools' HOME.
      if (aws && existsSync(join(home, ".aws"))) {
        try { symlinkSync(join(home, ".aws"), join(temp, ".aws"), "dir"); }
        catch (err) { rmSync(temp, { recursive: true, force: true }); throw err; }
      }
      return {
        argv: [launcher, ...params, "-D", "TEMP=" + temp, "-p", rules, "/bin/bash", "--noprofile", "--norc", "-c", command],
        // Build from scratch. In particular, do not pass provider credentials,
        // agent sockets, shell startup hooks, or the developer's real HOME.
        env: {
          HOME: temp, TMPDIR: temp, LANG: "en_US.UTF-8", LOXOMI_AGENT: "1",
          ...(aws ? { AWS_PAGER: "", AWS_CLI_AUTO_PROMPT: "off" } : {}),
          PATH: [dirname(bun), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":"),
          GIT_CONFIG_NOSYSTEM: "1", GIT_OPTIONAL_LOCKS: "0",
          ...(direct || shared ? { GIT_TERMINAL_PROMPT: "0", GIT_TEMPLATE_DIR: "", ...transport } : {}),
          ...(online ? { NODE_USE_SYSTEM_CA: "1", ...ca } : {}),
          ...identity,
        },
        dispose: () => rmSync(temp, { recursive: true, force: true }),
      };
    },
  };
}

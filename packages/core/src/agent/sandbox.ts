import { existsSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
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
(allow signal (target self))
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

function escapePath(path: string): string {
  return path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// A single star may span directories here. Overmatching narrows access.
function pathFilter(root: string, pattern: string): string {
  return "^" + escapePath(root) + "/" + pattern.split(/\*\*\//).map((part) =>
    part.split(/\*+/).map((word) => word.split("?").map(escapePath).join(".")).join(".*")
  ).join("(.*/)?") + "(/|$)";
}

/** Git updates directories, lock files and operation state by atomic rename.
 * Authorize the storage layout, independent of shell quoting or which tool
 * invoked Git. In a linked checkout the primary index and HEAD are separate. */
export function gitWriteFilter({ common, admin }: GitLayout): string {
  const shared = "(objects|refs|logs/refs|reftable|rr-cache)(/|$)|logs$|" +
    "(packed-refs|shallow|gc[.]log|info/refs)([.]lock)?$";
  // Seatbelt may match paths case-insensitively. An uppercase wildcard
  // would allow unrelated filenames, so list Git's operation files.
  const state = "HEAD|ORIG_HEAD|FETCH_HEAD|CHERRY_PICK_HEAD|REVERT_HEAD|REBASE_HEAD|AUTO_MERGE|" +
    "COMMIT_EDITMSG|SQUASH_MSG|MERGE_HEAD|MERGE_MODE|MERGE_MSG|MERGE_RR|MERGE_AUTOSTASH|" +
    "BISECT_START|BISECT_LOG|BISECT_NAMES|BISECT_TERMS|BISECT_EXPECTED_REV|BISECT_ANCESTORS_OK|BISECT_RUN";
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
  git?: (command: string, requester?: Principal) => { remote: boolean } | undefined;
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
      const git = writable ? worktrees?.git?.(command, requester) : undefined;
      const admins = repo && writable ? registeredAdmins(repo) : [];
      const siblings = repo && writable && worktrees && requester?.kind === "user" && requester.id === worktrees.owner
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
      const privateConfig = git ? "" : "config([.]worktree)?([.]lock)?|";
      const params = [
        "-D", "ROOT=" + cwd, "-D", "BUN=" + bun,
        "-D", "GIT=" + metadata + "(/|$)",
        "-D", "CONFIG=" + (git ? "^$" : metadata + "/(worktrees/[^/]+/)?config([.]worktree)?$"),
        "-D", "GIT_PRIVATE=" + metadata +
          "/(worktrees/[^/]+/|modules/.*/)?(" + privateConfig + "hooks|credentials|objects/info/alternates)(/|$)",
        "-D", "PRIVATE=" + prefix +
          "(env([.][^/]*)?|secondaxis|sah|loxomi|claude|codex|ssh|aws|gnupg|npmrc|netrc)(/|$)",
      ];
      let rules = profile;
      const ca = online ? trustedCaPaths(home) : {};
      if (online) {
        rules += developmentNetwork;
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
        const state = !git && repo.common === repo.admin && worktrees?.worktreeState?.(requester);
        if (state) {
          // Git creates a plain .git pointer in a new checkout. Grant creation
          // by location, independent of how a shell invokes Git. Existing
          // pointers remain protected against writes by arbitrary scripts.
          params.push("-D", "MARKER=^" + escapePath(cwd) + "/[.]worktrees/[^/]+/[.]git$");
          rules += '(allow file-write-create (regex (param "MARKER")))\n';
        }
        const local = git || state ? new Set(linkedCheckouts(repo, admins).filter(path => path.startsWith(cwd + sep))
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
      rules += protections;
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
      const socket = process.env.SSH_AUTH_SOCK;
      const known = join(home, ".ssh", "known_hosts");
      if (online && git?.remote && socket && existsSync(socket) && existsSync(known) && !known.includes("'")) {
        const agentPath = join(realpathSync(dirname(socket)), basename(socket));
        params.push("-D", "AGENT=" + agentPath, "-D", "KNOWN=" + known);
        rules += '(allow network-outbound (literal (param "AGENT")))\n(allow file-read* (literal (param "KNOWN")))\n';
        transport.SSH_AUTH_SOCK = agentPath;
        transport.GIT_SSH_COMMAND = "/usr/bin/ssh -F /dev/null -o BatchMode=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile='" + known + "'";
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
          HOME: temp, TMPDIR: temp, LANG: "en_US.UTF-8",
          ...(aws ? { AWS_PAGER: "", AWS_CLI_AUTO_PROMPT: "off" } : {}),
          PATH: [dirname(bun), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":"),
          GIT_CONFIG_NOSYSTEM: "1", GIT_OPTIONAL_LOCKS: "0",
          ...(git ? { GIT_TERMINAL_PROMPT: "0", GIT_TEMPLATE_DIR: "", ...transport } : {}),
          ...(online ? { NODE_USE_SYSTEM_CA: "1", ...ca } : {}),
          ...(repo && writable ? cachedIdentity?.env : {}),
        },
        dispose: () => rmSync(temp, { recursive: true, force: true }),
      };
    },
  };
}

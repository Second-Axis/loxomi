// What runs on the remote: a read-only probe, the confirmed setup steps, and
// LM's own helper commands (lm machines here|up|down|token) once installed.
// Every script is plain POSIX sh sent as one ssh command; arguments are quoted.
//
// Task 120: the remote needs only SSH, a POSIX shell and tar. Bun comes from this Mac (fetched once
// from Bun's GitHub release for the remote's OS and CPU, checked against the release's SHA-256 sums,
// cached under ~/.loxomi/cache/bun) and is copied over ssh into ~/.loxomi/bun on the remote. The
// remote web UI (and with it Node.js and npm) is only for `--ui remote`.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { inflateRawSync } from "node:zlib";
import type { MachineErrorCode, MachineRecord, RemoteCheck, SetupStep, SetupStepId } from "./contract";
import { quote, sshExec, type ExecResult } from "./ssh";
import { failure } from "./store";

/** The LM this code runs from: a checkout, whose HEAD commit setup installs, or LM.app's built-in LM. */
export const LM_ROOT = resolve(import.meta.dir, "../../../..");
const PATH_FIX = 'PATH="$HOME/.loxomi/bun/bin:$HOME/.bun/bin:$PATH:/usr/local/bin:/opt/homebrew/bin"; export PATH; umask 077; ';
/** The wrapper setup writes on the remote. */
export const REMOTE_LM = "$HOME/.loxomi/lm/bin/lm";
const MIN_NODE = 20;
/** A Bun older than this on the remote gets LM's own Bun beside it (~/.loxomi/bun comes first on PATH). */
const MIN_BUN = [1, 2, 0];
/** Free space setup needs in the remote $HOME: Bun, LM and its packages, with room to spare. */
export const MIN_DISK_MB = 600;

/** LM.app's built-in LM is no git checkout. It carries its commit and that commit's sources as a tar
 *  (apps/desktop/scripts/bundle-lm.ts). */
export function bundledSource(root = LM_ROOT): { commit: string; tar: string } | undefined {
  const tar = join(root, "lm-source.tar"), marker = join(root, ".lm-commit");
  if (!existsSync(tar) || !existsSync(marker)) return;
  const commit = readFileSync(marker, "utf8").trim();
  return /^[0-9a-f]{40}$/.test(commit) ? { commit, tar } : undefined;
}

export function localCommit(root = LM_ROOT): string {
  const bundled = bundledSource(root);
  if (bundled) return bundled.commit;
  const r = Bun.spawnSync(["git", "-C", root, "rev-parse", "HEAD"], { stdout: "pipe", stderr: "pipe" });
  const commit = r.stdout.toString().trim();
  if (r.exitCode !== 0 || !/^[0-9a-f]{40}$/.test(commit)) throw failure("setup_failed", "LM is not running from a git checkout, so there is no commit to install.");
  return commit;
}

const PROBE = PATH_FIX + [
  'printf "os=%s\\n" "$(uname -s)"',
  'printf "arch=%s\\n" "$(uname -m)"',
  'printf "home=%s\\n" "$HOME"',
  'command -v bun >/dev/null 2>&1 && printf "bun=%s\\n" "$(bun --version 2>/dev/null)"',
  'command -v node >/dev/null 2>&1 && printf "node=%s\\n" "$(node --version 2>/dev/null)"',
  'command -v npm >/dev/null 2>&1 && printf "npm=%s\\n" "$(npm --version 2>/dev/null)"',
  'for t in tar curl unzip gzip; do command -v $t >/dev/null 2>&1 && printf "%s=1\\n" $t; done',
  'df -Pk "$HOME" 2>/dev/null | awk \'NR==2 {print "diskkb=" $4}\'',
  '{ ls /lib/ld-musl-* /usr/lib/ld-musl-* >/dev/null 2>&1 || ldd --version 2>&1 | grep -qi musl; } && printf "musl=1\\n"',
  'if [ -r /proc/cpuinfo ]; then grep -qw avx2 /proc/cpuinfo && printf "avx2=1\\n" || printf "avx2=0\\n"; ' +
    'elif [ "$(uname -s)" = Darwin ] && [ "$(uname -m)" = x86_64 ]; then sysctl -n machdep.cpu.leaf7_features 2>/dev/null | grep -qw AVX2 && printf "avx2=1\\n" || printf "avx2=0\\n"; fi',
  'c="$HOME/.loxomi/lm/current/.lm-commit"; [ -f "$c" ] && [ -x "$HOME/.loxomi/lm/bin/lm" ] && printf "lm=%s\\n" "$(cat "$c")"',
  "true",
].join("; ");

/** The Bun build for a remote, as Bun's releases name it, or null when Bun has none. */
export function bunTarget(os: string, arch: string, musl: boolean, avx2: boolean | null): string | null {
  const x64 = ["x86_64", "amd64"].includes(arch), arm = ["aarch64", "arm64"].includes(arch);
  if (os === "Linux" && x64) return "bun-linux-x64" + (musl ? "-musl" : "") + (avx2 === false ? "-baseline" : "");
  if (os === "Linux" && arm) return "bun-linux-aarch64" + (musl ? "-musl" : "");
  if (os === "Darwin" && x64) return "bun-darwin-x64" + (avx2 === false ? "-baseline" : "");
  if (os === "Darwin" && arm) return "bun-darwin-aarch64";
  return null;
}

const older = (version: string | null, min: number[]) => {
  const v = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version ?? "");
  if (!v) return true;
  for (let i = 0; i < 3; i++) { const d = Number(v[i + 1]) - min[i]!; if (d) return d < 0; }
  return false;
};

export function parseProbe(machine: string, out: string, commit: string, o: { remoteUi?: boolean } = {}): RemoteCheck {
  const v: Record<string, string> = {};
  for (const line of out.split("\n")) {
    const i = line.indexOf("=");
    if (i > 0) v[line.slice(0, i)] = line.slice(i + 1).trim();
  }
  const tools = {
    bun: v.bun || null, node: v.node || null, npm: v.npm || null,
    tar: v.tar === "1", curl: v.curl === "1", unzip: v.unzip === "1", gzip: v.gzip === "1",
  };
  const installed = /^[0-9a-f]{40}$/.test(v.lm ?? "") ? v.lm! : null;
  const blockers: RemoteCheck["blockers"] = [];
  const os = v.os ?? "", arch = v.arch ?? "";
  const target = bunTarget(os, arch, v.musl === "1", v.avx2 === undefined ? null : v.avx2 === "1");
  const diskFreeMb = /^\d+$/.test(v.diskkb ?? "") ? Math.floor(Number(v.diskkb) / 1024) : undefined;
  if (!["Linux", "Darwin"].includes(os)) blockers.push({ code: "unsupported_remote", message: "LM runs on Linux and macOS computers. This one runs " + (os || "an unknown system") + "." });
  else if (!["x86_64", "amd64", "aarch64", "arm64"].includes(arch)) blockers.push({ code: "unsupported_remote", message: "LM runs on 64-bit Intel/AMD (x86_64) and ARM (arm64) processors. This computer has " + (arch || "an unknown processor") + "." });
  if (!tools.tar) blockers.push({ code: "prerequisite_missing", message: "The machine has no tar command, which LM needs to copy itself there. Ask its administrator to install tar." });
  const bunOk = !!tools.bun && !older(tools.bun, MIN_BUN);
  if (o.remoteUi) {
    const nodeMajor = Number(/^v?(\d+)/.exec(tools.node ?? "")?.[1] ?? 0);
    if (nodeMajor < MIN_NODE) blockers.push({ code: "prerequisite_missing", message: tools.node ? "Node.js " + tools.node + " is too old for the remote web UI. Install Node.js " + MIN_NODE + " or newer, or use LM's own web app (the default)." : "The remote web UI needs Node.js " + MIN_NODE + " or newer there. Use LM's own web app (the default) instead." });
    if (!tools.npm) blockers.push({ code: "prerequisite_missing", message: "The remote web UI needs npm there. Use LM's own web app (the default) instead." });
  }
  const steps: SetupStep[] = [];
  const needsInstall = installed !== commit;
  const needMb = (bunOk ? 0 : 100) + (needsInstall ? 300 : 0);
  if (needMb && diskFreeMb !== undefined && diskFreeMb < Math.max(needMb, MIN_DISK_MB) && blockers.every((b) => b.code !== "unsupported_remote"))
    blockers.push({ code: "disk_full", message: "LM needs about " + Math.max(needMb, MIN_DISK_MB) + " MB free in your home folder on the machine, and it has " + diskFreeMb + " MB. Free up some space there, then connect again." });
  if (!bunOk && target) steps.push({ id: "install-bun", description: "Copy Bun " + Bun.version + " (" + target.replace(/^bun-/, "") + ") from this Mac into ~/.loxomi/bun there. No sudo." });
  if (needsInstall) {
    steps.push(
      { id: "copy-lm", description: "Copy LM " + commit.slice(0, 12) + " from this Mac into ~/.loxomi/lm/" + commit.slice(0, 12) + "…" },
      { id: "install-deps", description: "Install LM's packages there with Bun (downloads from registry.npmjs.org)." },
      ...(o.remoteUi ? [{ id: "install-ui-deps" as const, description: "Run npm ci for the remote web UI there (apps/factory-ui)." }] : []),
      { id: "select", description: "Point ~/.loxomi/lm/current at it and write the ~/.loxomi/lm/bin/lm launcher." },
    );
  }
  return {
    machine, os, arch, home: v.home ?? "", tools, bunTarget: target, ...(diskFreeMb !== undefined ? { diskFreeMb } : {}),
    lm: { localCommit: commit, installedCommit: installed, current: installed === commit },
    ready: !!installed && bunOk && blockers.length === 0,
    steps, blockers,
  };
}

export async function probe(record: MachineRecord, control: string, commit = localCommit(), o: { remoteUi?: boolean } = {}): Promise<RemoteCheck> {
  const r = await sshExec(record, control, PROBE, { timeoutMs: 30_000 });
  if (r.code !== 0 && !r.stdout.includes("os=")) throw failure("ssh_failed", "The remote probe failed: " + (r.stderr.trim().split("\n").pop() ?? "no detail"));
  return parseProbe(record.id, r.stdout, commit, o);
}

// ------------------------------------------------------------------ Bun from this Mac

/** Reads one file out of a zip archive (stored or deflated entries; no zip64). */
export function unzipEntry(zip: Uint8Array, name: string): Uint8Array {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  let eocd = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 65_557); i--) if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error("not a zip archive");
  const count = view.getUint16(eocd + 10, true);
  let at = view.getUint32(eocd + 16, true);
  const decoder = new TextDecoder();
  for (let n = 0; n < count; n++) {
    if (view.getUint32(at, true) !== 0x02014b50) throw new Error("bad zip directory");
    const method = view.getUint16(at + 10, true), size = view.getUint32(at + 20, true);
    const nameLen = view.getUint16(at + 28, true), extraLen = view.getUint16(at + 30, true), commentLen = view.getUint16(at + 32, true);
    const local = view.getUint32(at + 42, true);
    const entry = decoder.decode(zip.subarray(at + 46, at + 46 + nameLen));
    if (entry === name) {
      const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
      const data = zip.subarray(start, start + size);
      if (method === 0) return data;
      if (method === 8) return new Uint8Array(inflateRawSync(data));
      throw new Error("unsupported zip compression " + method);
    }
    at += 46 + nameLen + extraLen + commentLen;
  }
  throw new Error(name + " is not in the archive");
}

const BUN_RELEASES = "https://github.com/oven-sh/bun/releases/download/bun-v";

/**
 * The Bun binary for a remote target, on this Mac: this Mac's own when the target matches, else
 * Bun's release zip, verified against the release's SHA256SUMS and cached under <root>/cache/bun.
 */
export async function bunFor(target: string, root = join(process.env.HOME || homedir(), ".loxomi"), version = Bun.version, get: typeof fetch = fetch): Promise<Uint8Array> {
  const local = bunTarget(process.platform === "darwin" ? "Darwin" : process.platform === "linux" ? "Linux" : "", process.arch === "arm64" ? "arm64" : "x86_64", false, null);
  if (target === local && process.platform === "darwin" && version === Bun.version) return new Uint8Array(readFileSync(process.execPath));
  const dir = join(root, "cache", "bun", version);
  const cached = join(dir, target);
  if (existsSync(cached)) return new Uint8Array(readFileSync(cached));
  const fail = (why: string) => failure("setup_failed", "LM couldn't get Bun " + version + " for the machine on this Mac: " + why);
  let sums: string, zip: Uint8Array;
  try {
    const s = await get(BUN_RELEASES + version + "/SHASUMS256.txt", { signal: AbortSignal.timeout(60_000) });
    if (!s.ok) throw fail("its checksum list answered " + s.status + ".");
    sums = await s.text();
    const z = await get(BUN_RELEASES + version + "/" + target + ".zip", { signal: AbortSignal.timeout(600_000) });
    if (!z.ok) throw fail(target + ".zip answered " + z.status + ".");
    zip = new Uint8Array(await z.arrayBuffer());
  } catch (e) {
    if ((e as { code?: string }).code === "setup_failed") throw e;
    throw fail("this Mac couldn't download it from github.com (" + (e as Error).message + "). Check this Mac's internet connection.");
  }
  const want = new RegExp("^([0-9a-f]{64})\\s+\\*?" + target.replace(/[.-]/g, "\\$&") + "\\.zip$", "m").exec(sums)?.[1];
  const got = createHash("sha256").update(zip).digest("hex");
  if (!want || want !== got) throw fail("the download didn't match Bun's published checksum.");
  const binary = unzipEntry(zip, target + "/bun");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = cached + "." + crypto.randomUUID();
  writeFileSync(tmp, binary, { mode: 0o700 });
  renameSync(tmp, cached);
  return binary;
}

/** A failed step's output, as the owner's problem: the disk, the network, or the step itself. */
export function stepFailure(step: SetupStepId, detail: string): { code: MachineErrorCode; message: string } {
  if (/No space left on device|ENOSPC|Disk quota exceeded|EDQUOT/i.test(detail))
    return { code: "disk_full", message: "The machine ran out of disk space during setup. Free up space in your home folder there, then connect again." };
  if (step === "install-deps" && /ConnectionRefused|ConnectionClosed|FailedToOpenSocket|getaddrinfo|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNREFUSED|ECONNRESET|Unable to connect|network|DNS|timed? ?out|lm-no-internet/i.test(detail))
    return { code: "no_internet", message: "The machine can't reach the internet (registry.npmjs.org), which LM needs to install its packages there. Check the machine's network, or its proxy settings, then connect again." };
  return { code: "setup_failed", message: "Setup step " + step + " failed: " + detail };
}

// bun install's output is kept for the error, and its own exit status decides (a pipe into tail would hide it).
// On a failure, a quick fetch tells a missing internet connection apart from anything else.
// The registry ping comes first: without internet, bun install keeps retrying for minutes.
const INSTALL_DEPS = 'LM_REGISTRY="${BUN_CONFIG_REGISTRY:-${NPM_CONFIG_REGISTRY:-https://registry.npmjs.org/}}" ' +
  'bun -e \'await fetch(new URL("-/ping", process.env.LM_REGISTRY.replace(/\\/?$/, "/")), { signal: AbortSignal.timeout(15000) })\' ' +
  '>/dev/null 2>&1 || { echo lm-no-internet >&2; exit 1; }; ' +
  'out=$(bun install --frozen-lockfile 2>&1) || { printf "%s\\n" "$out" | tail -6 >&2; exit 1; }; ' +
  'printf "%s\\n" "$out" | tail -3';

function stepScript(step: SetupStepId, commit: string, o: { gzip?: boolean } = {}): string {
  const dir = '"$HOME/.loxomi/lm/' + commit + '"';
  const part = '"$HOME/.loxomi/lm/' + commit + '.partial"';
  switch (step) {
    case "install-bun":
      return PATH_FIX + 'set -e; mkdir -p "$HOME/.loxomi/bun/bin"; chmod 700 "$HOME/.loxomi" "$HOME/.loxomi/bun"; ' +
        (o.gzip ? "gzip -dc" : "cat") + ' > "$HOME/.loxomi/bun/bin/bun.partial"; chmod 700 "$HOME/.loxomi/bun/bin/bun.partial"; ' +
        'mv -f "$HOME/.loxomi/bun/bin/bun.partial" "$HOME/.loxomi/bun/bin/bun"; "$HOME/.loxomi/bun/bin/bun" --version';
    case "copy-lm":
      return PATH_FIX + "set -e; mkdir -p \"$HOME/.loxomi/lm\"; chmod 700 \"$HOME/.loxomi\" \"$HOME/.loxomi/lm\"; " +
        "if [ -f " + dir + "/.lm-ready ]; then cat >/dev/null; exit 0; fi; rm -rf " + part + "; mkdir -p " + part + "; tar -xf - -C " + part + "; " +
        "printf '%s\\n' " + quote(commit) + " > " + part + "/.lm-commit";
    case "install-deps":
      return PATH_FIX + "set -e; [ -f " + dir + "/.lm-ready ] && exit 0; cd " + part + "; " + INSTALL_DEPS;
    case "install-ui-deps":
      return PATH_FIX + "set -e; [ -f " + dir + "/.lm-ready ] && exit 0; cd " + part + "/apps/factory-ui; " +
        'out=$(npm ci --workspaces=false --no-audit --no-fund --loglevel=error 2>&1) || { printf "%s\\n" "$out" | tail -6 >&2; exit 1; }; printf "%s\\n" "$out" | tail -3';
    case "select":
      return PATH_FIX + "set -e; cd \"$HOME/.loxomi/lm\"; if [ ! -f " + dir + "/.lm-ready ]; then touch " + part + "/.lm-ready; rm -rf " + dir + "; mv " + part + " " + dir + "; fi; " +
        "ln -sfn " + quote(commit) + " current; mkdir -p bin; " +
        "printf '%s\\n' '#!/bin/sh' 'PATH=\"$HOME/.loxomi/bun/bin:$HOME/.bun/bin:$PATH:/usr/local/bin:/opt/homebrew/bin\"; export PATH' 'umask 077' " +
        "'exec bun --no-env-file \"$HOME/.loxomi/lm/current/packages/cli/src/main.ts\" \"$@\"' > bin/lm.next && chmod 700 bin/lm.next && mv -f bin/lm.next bin/lm";
  }
}

/** Runs the confirmed setup plan. Steps are idempotent; a failed step leaves the previous install selected. */
export async function runSetup(record: MachineRecord, control: string, check: RemoteCheck,
  onStep: (step: SetupStepId, status: "running" | "done" | "failed", detail?: string) => void, root = LM_ROOT,
  cacheRoot = join(process.env.HOME || homedir(), ".loxomi")): Promise<void> {
  if (check.blockers.length) throw failure(check.blockers[0]!.code, check.blockers.map((b) => b.message).join(" "));
  const commit = check.lm.localCommit;
  for (const step of check.steps) {
    onStep(step.id, "running");
    let r: ExecResult;
    if (step.id === "install-bun") {
      if (!check.bunTarget) throw failure("unsupported_remote", "Bun has no build for this machine's system.");
      let binary: Uint8Array;
      try { binary = await bunFor(check.bunTarget, cacheRoot); }
      catch (e) { onStep(step.id, "failed", (e as Error).message); throw e; }
      const gzip = !!check.tools.gzip;
      r = await sshExec(record, control, stepScript(step.id, commit, { gzip }), { stdin: gzip ? Bun.gzipSync(binary as Uint8Array<ArrayBuffer>) : binary, timeoutMs: 900_000 });
      if (r.code === 0 && r.stdout.trim().split("\n").pop() !== Bun.version) r = { ...r, code: 1, stderr: "The copied Bun didn't run there: " + (r.stderr || r.stdout).trim().slice(-200) };
    } else if (step.id === "copy-lm") {
      const bundled = bundledSource(root);
      const archive = Bun.spawn(bundled?.commit === commit ? ["/bin/cat", bundled.tar] : ["git", "-C", root, "archive", "--format=tar", commit], { stdout: "pipe", stderr: "pipe" });
      r = await sshExec(record, control, stepScript(step.id, commit), { stdin: archive.stdout, timeoutMs: 600_000 });
      if ((await archive.exited) !== 0) r = { ...r, code: r.code || 1, stderr: "reading LM's sources failed: " + (await new Response(archive.stderr).text()) };
    } else r = await sshExec(record, control, stepScript(step.id, commit), { timeoutMs: 900_000 });
    if (r.code !== 0) {
      const all = (r.stderr + "\n" + r.stdout).trim();
      const detail = (r.stderr || r.stdout).trim().split("\n").filter((l) => l !== "lm-no-internet").slice(-3).join(" ").slice(0, 400);
      const f = stepFailure(step.id, all);
      onStep(step.id, "failed", f.code === "setup_failed" ? detail : f.message);
      throw failure(f.code, f.code === "setup_failed" ? "Setup step " + step.id + " failed: " + detail : f.message);
    }
    onStep(step.id, "done");
  }
}

/** Runs `lm machines <args> --json` on the remote and parses its one JSON answer. */
/**
 * Stops the web UI that an older install started. A newer install can't verify that process as
 * its own (WebService ties it to its install directory), so the install that started it stops it.
 */
export async function stopWebOf(record: MachineRecord, control: string, commit: string): Promise<void> {
  if (!/^[0-9a-f]{40}$/.test(commit)) return;
  const main = '"$HOME/.loxomi/lm/' + commit + '/packages/cli/src/main.ts"';
  await sshExec(record, control, PATH_FIX + "[ -f " + main + ' ] || exit 0; cd "$HOME" && exec bun --no-env-file ' + main + " web stop", { timeoutMs: 120_000 });
}

export async function remoteLm<T>(record: MachineRecord, control: string, args: string[], timeoutMs = 60_000): Promise<T> {
  const r = await sshExec(record, control, PATH_FIX + REMOTE_LM + " machines " + args.map(quote).join(" ") + " --json", { timeoutMs });
  const line = r.stdout.trim().split("\n").pop() ?? "";
  let body: { ok?: boolean; error?: { code?: string; message?: string } } & Record<string, unknown>;
  try { body = JSON.parse(line); } catch {
    throw failure("ssh_failed", "The remote LM did not answer (" + ((r.stderr || r.stdout).trim().split("\n").pop() ?? "exit " + r.code).slice(0, 300) + ").");
  }
  if (!body.ok) throw Object.assign(failure("internal", body.error?.message ?? "The remote LM failed."), { code: body.error?.code ?? "internal" });
  return body as T;
}

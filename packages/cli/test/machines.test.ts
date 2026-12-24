// Remote machines (docs/REMOTE-MACHINES.md): contract helpers, the saved-machine
// store, ssh arguments and error mapping, the remote probe, the web proxy, project
// status, the remote-clients API and the host's POST /factory route. No ssh is run
// here; the Docker sshd check is scripts/machines-test (see the doc).
import { afterEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CapabilityBroker, Ledger } from "@secondaxis/core";
import { HarnessServer } from "@secondaxis/server";
import { relayOp, ownerOp } from "../../remote/src/policy";
import {
  formatTarget, isMachineOp, machineId, MACHINE_OPS, parseRemoteTarget, parseTarget, remoteProjectId, type MachineView,
} from "../src/machines/contract";
import { createKey, home as keysHome, listKeys, sshDir } from "../src/machines/keys";
import { hostKeyAnswer, parsePrompt, promptKey } from "../src/machines/prompts";
import { configHosts, listHosts, writeHostBlock } from "../src/machines/sshConfig";
import { linkPaths, readStatus } from "../src/machines/link";
import { localProjects, projectStatus, type Registration } from "../src/machines/projects";
import { WebProxy } from "../src/machines/proxy";
import { bundledSource, bunFor, bunTarget, localCommit, parseProbe, stepFailure, unzipEntry } from "../src/machines/remote";
import { factoryRoute, remoteClients } from "../src/machines/remoteClients";
import { askpassEnv, classify, fingerprintOf, hostKeyChange, quote, replaceCommand, sshArgs } from "../src/machines/ssh";
import { MachineStore } from "../src/machines/store";
import { Machines } from "../src/machines/api";
import { workspaceId } from "../src/agentStore";
import { listProject, listRemoteProject, parseProcNet } from "../src/webService";

const dirs: string[] = [];
const temp = () => { const d = mkdtempSync(join(tmpdir(), "lm-machines-")); dirs.push(d); return d; };
const stops: (() => void)[] = [];
afterEach(() => {
  for (const s of stops.splice(0)) s();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const code = (fn: () => unknown) => { try { fn(); return "none"; } catch (e) { return (e as { code?: string }).code; } };

// ------------------------------------------------------------------ contract

test("parseTarget: aliases and user@host[:port], never anything ssh could read as an option", () => {
  expect(parseTarget("devbox")).toEqual({ kind: "alias", alias: "devbox" });
  expect(parseTarget("me@10.0.0.5")).toEqual({ kind: "address", host: "10.0.0.5", user: "me" });
  expect(parseTarget("me@box.example.com:2222")).toEqual({ kind: "address", host: "box.example.com", user: "me", port: 2222 });
  expect(parseTarget("box:22")).toEqual({ kind: "address", host: "box", port: 22 });
  expect(parseTarget("me@[fe80::1]:2200")).toEqual({ kind: "address", host: "fe80::1", user: "me", port: 2200 });
  for (const bad of ["", "-oProxyCommand=touch /tmp/x", "a b", "me@-host", "box:0", "box:70000", "me@host:22x", "%h", "a;b", "me@", "@host"])
    expect(code(() => parseTarget(bad))).toBe("invalid_target");
  for (const t of ["devbox", "me@10.0.0.5", "me@box.example.com:2222", "me@[fe80::1]:2200"]) expect(formatTarget(parseTarget(t))).toBe(t);
});

test("machine ids are slugs, never local; targets and op names validate", () => {
  expect(machineId("My Dev Box!")).toBe("my-dev-box");
  expect(machineId("Local")).toBe("local-ssh");
  expect(code(() => machineId("!!!"))).toBe("invalid_name");
  const p = "a".repeat(64);
  expect(parseRemoteTarget(undefined)).toBeUndefined();
  expect(parseRemoteTarget({ machine: "local", project: p })).toEqual({ machine: "local", project: p });
  for (const bad of [null, "x", { machine: "Bad Id", project: p }, { machine: "box", project: "short" }, { machine: "box", project: p, extra: 1 }])
    expect(code(() => parseRemoteTarget(bad))).toBe("invalid_request");
  expect(MACHINE_OPS.every(isMachineOp)).toBe(true);
  expect(isMachineOp("send")).toBe(false);
});

test("the relay and the connector's owner gate accept the four machine ops; local-only ops stay refused", () => {
  for (const op of MACHINE_OPS) { expect(relayOp(op)).toBe(true); expect(ownerOp(op)).toBe(true); }
  for (const op of ["projects", "remote-owner-approve", "sign-in"]) expect(relayOp(op)).toBe(false);
});

// ------------------------------------------------------------------ store

test("saved machines persist in a 0600 file, by id or name, with no duplicates and recent projects capped", () => {
  const root = temp();
  const store = new MachineStore(root);
  const a = store.add("me@10.0.0.5:2222", "Lab");
  expect(a).toMatchObject({ id: "lab", name: "Lab", target: "me@10.0.0.5:2222", recentProjects: [] });
  expect(store.add("devbox").id).toBe("devbox");
  expect(code(() => store.add("other", "lab"))).toBe("duplicate");
  expect(code(() => store.add("me@10.0.0.5:2222", "Again"))).toBe("duplicate");
  expect(new MachineStore(root).get("LAB").id).toBe("lab");
  expect(statSync(store.path).mode & 0o777).toBe(0o600);
  for (let i = 0; i < 25; i++) store.opened("lab", "/p/" + i);
  store.opened("lab", "/p/3");
  const lab = store.get("lab");
  expect(lab.recentProjects.length).toBe(20);
  expect(lab.recentProjects[0]).toBe("/p/3");
  expect(lab.lastConnectedAt).toBeString();
  store.remove("lab");
  expect(code(() => store.get("lab"))).toBe("not_found");
  expect(store.list().map((m) => m.id)).toEqual(["devbox"]);
});

// ------------------------------------------------------------------ ssh

test("ssh always runs in BatchMode with host keys left to the owner's config, and maps ssh's errors", () => {
  const record = new MachineStore(temp()).add("me@box.example.com:2222", "box");
  const saved = process.env.LM_SSH_CONFIG;
  delete process.env.LM_SSH_CONFIG;
  try {
    const args = sshArgs(record, "/tmp/c.ssh", ["-N"]);
    expect(args.join(" ")).not.toMatch(/StrictHostKeyChecking|UserKnownHostsFile|-F /);
    expect(args).toContain("BatchMode=yes");
    expect(args.slice(-4)).toEqual(["-l", "me", "--", "box.example.com"]);
    expect(args[args.indexOf("-p") + 1]).toBe("2222");
    process.env.LM_SSH_CONFIG = "/tmp/test_config";
    expect(sshArgs(record, "/tmp/c.ssh").slice(0, 2)).toEqual(["-F", "/tmp/test_config"]);
  } finally {
    if (saved === undefined) delete process.env.LM_SSH_CONFIG; else process.env.LM_SSH_CONFIG = saved;
  }
  expect(classify("@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@").code).toBe("host_key_changed");
  expect(classify("No ED25519 host key is known for box and you have requested strict checking.\nHost key verification failed.").code).toBe("host_key_unknown");
  expect(classify("me@box: Permission denied (publickey).").code).toBe("auth_failed");
  expect(classify("ssh: connect to host box port 22: Connection refused").code).toBe("unreachable");
  expect(classify("ssh: Could not resolve hostname nope: nodename nor servname provided").code).toBe("unreachable");
  expect(classify("something else").code).toBe("ssh_failed");
  expect(quote("it's $HOME")).toBe("'it'\\''s $HOME'");
});

// ------------------------------------------------------------------ probe

test("the probe decides ready, the setup steps and what setup cannot fix", () => {
  const commit = "c".repeat(40);
  // Task 120: a bare machine (no Node, npm, curl or unzip) needs only tar; Bun comes from this Mac.
  const fresh = parseProbe("box", "os=Linux\narch=x86_64\nhome=/home/me\ntar=1\ngzip=1\ndiskkb=4194304\navx2=1\n", commit);
  expect(fresh.ready).toBe(false);
  expect(fresh.blockers).toEqual([]);
  expect(fresh.bunTarget).toBe("bun-linux-x64");
  expect(fresh.diskFreeMb).toBe(4096);
  expect(fresh.steps.map((s) => s.id)).toEqual(["install-bun", "copy-lm", "install-deps", "select"]);
  // The remote web UI (--ui remote) still needs Node.js and npm, and installs their packages.
  const withUi = parseProbe("box", "os=Linux\narch=x86_64\nhome=/home/me\nnode=v22.1.0\nnpm=10.0.0\ntar=1\n", commit, { remoteUi: true });
  expect(withUi.steps.map((s) => s.id)).toEqual(["install-bun", "copy-lm", "install-deps", "install-ui-deps", "select"]);
  expect(parseProbe("box", "os=Linux\narch=x86_64\nhome=/h\ntar=1\n", commit, { remoteUi: true }).blockers.map((b) => b.code)).toEqual(["prerequisite_missing", "prerequisite_missing"]);
  const current = parseProbe("box", "os=Darwin\narch=arm64\nhome=/Users/me\nbun=1.3.11\ntar=1\nlm=" + commit + "\n", commit);
  expect(current).toMatchObject({ ready: true, steps: [], lm: { current: true, installedCommit: commit }, bunTarget: "bun-darwin-aarch64" });
  const older = parseProbe("box", "os=Linux\narch=aarch64\nhome=/h\nbun=1.3.11\ntar=1\nmusl=1\nlm=" + "d".repeat(40), commit);
  expect(older.ready).toBe(true);
  expect(older.lm.current).toBe(false);
  expect(older.bunTarget).toBe("bun-linux-aarch64-musl");
  expect(older.steps.map((s) => s.id)).toEqual(["copy-lm", "install-deps", "select"]);
  // An old Bun gets LM's own beside it.
  expect(parseProbe("box", "os=Linux\narch=x86_64\nhome=/h\nbun=1.0.3\ntar=1\navx2=0\n", commit).steps.map((s) => s.id)[0]).toBe("install-bun");
  expect(parseProbe("box", "os=Linux\narch=x86_64\nhome=/h\ntar=1\navx2=0\n", commit).bunTarget).toBe("bun-linux-x64-baseline");
  const blocked = parseProbe("box", "os=FreeBSD\narch=riscv64\nhome=/h\n", commit);
  expect(blocked.ready).toBe(false);
  expect(blocked.blockers.map((b) => b.code)).toEqual(["unsupported_remote", "prerequisite_missing"]);
  expect(parseProbe("box", "os=Linux\narch=i686\nhome=/h\ntar=1\n", commit).blockers.map((b) => b.message)[0]).toContain("i686");
  const full = parseProbe("box", "os=Linux\narch=x86_64\nhome=/h\ntar=1\ndiskkb=102400\n", commit);
  expect(full.blockers).toMatchObject([{ code: "disk_full" }]);
  expect(full.blockers[0]!.message).toContain("100 MB");
});

test("setup failures name the owner's problem: disk, network, or the step", () => {
  expect(stepFailure("copy-lm", "tar: write error: No space left on device").code).toBe("disk_full");
  expect(stepFailure("install-deps", "error: ConnectionRefused downloading package\nlm-no-internet").code).toBe("no_internet");
  expect(stepFailure("install-deps", "error: getaddrinfo ENOTFOUND registry.npmjs.org").code).toBe("no_internet");
  expect(stepFailure("select", "mv: permission denied")).toMatchObject({ code: "setup_failed", message: "Setup step select failed: mv: permission denied" });
});

test("Bun comes from its release zip, checked against the published SHA-256, then cached", async () => {
  const root = temp();
  const binary = new TextEncoder().encode("#!fake bun binary " + "x".repeat(2000));
  // A real zip with one deflated entry, made by the system zip tool.
  const dir = temp();
  mkdirSync(join(dir, "bun-linux-x64"));
  writeFileSync(join(dir, "bun-linux-x64", "bun"), binary);
  const z = Bun.spawnSync(["zip", "-q", "-r", "bun-linux-x64.zip", "bun-linux-x64"], { cwd: dir });
  expect(z.exitCode).toBe(0);
  const zip = new Uint8Array(readFileSync(join(dir, "bun-linux-x64.zip")));
  expect(new TextDecoder().decode(unzipEntry(zip, "bun-linux-x64/bun"))).toBe(new TextDecoder().decode(binary));
  const sum = new Bun.CryptoHasher("sha256").update(zip).digest("hex");
  const asked: string[] = [];
  const get = (async (url: string) => {
    asked.push(url);
    if (url.endsWith("SHASUMS256.txt")) return new Response(sum + "  bun-linux-x64.zip\n" + "0".repeat(64) + "  bun-linux-x64-musl.zip\n");
    return new Response(zip);
  }) as unknown as typeof fetch;
  const got = await bunFor("bun-linux-x64", root, "1.3.11", get);
  expect(got.length).toBe(binary.length);
  expect(asked).toEqual(["https://github.com/oven-sh/bun/releases/download/bun-v1.3.11/SHASUMS256.txt", "https://github.com/oven-sh/bun/releases/download/bun-v1.3.11/bun-linux-x64.zip"]);
  // Cached: no second download.
  await bunFor("bun-linux-x64", root, "1.3.11", get);
  expect(asked.length).toBe(2);
  // A zip that doesn't match the published sum is refused and nothing is cached.
  const bad = (async (url: string) => url.endsWith(".txt") ? new Response("1".repeat(64) + "  bun-linux-x64-musl.zip\n") : new Response(zip)) as unknown as typeof fetch;
  expect(await bunFor("bun-linux-x64-musl", root, "1.3.11", bad).then(() => "none", (e) => e.code)).toBe("setup_failed");
  expect(bunTarget("Linux", "armv7l", false, null)).toBeNull();
});

// ------------------------------------------------------------------ task 120: prompts, keys, host keys, ssh config

test("ssh's questions become prompts: host key with fingerprint, password, passphrase, other codes", () => {
  const hk = parsePrompt("The authenticity of host '[127.0.0.1]:2241 ([127.0.0.1]:2241)' can't be established.\nED25519 key fingerprint is: SHA256:GktaWTbzqEtOS9MEHi/p9qj5X99A2kAgMYVepwvzrR0\nThis key is not known by any other names.\nAre you sure you want to continue connecting (yes/no/[fingerprint])? ", "lm-test");
  expect(hk).toMatchObject({ kind: "host-key", host: "[127.0.0.1]:2241", keyType: "ED25519", fingerprint: "SHA256:GktaWTbzqEtOS9MEHi/p9qj5X99A2kAgMYVepwvzrR0" });
  // The answer is the exact fingerprint, so ssh refuses any other key.
  expect(hostKeyAnswer(hk)).toBe("SHA256:GktaWTbzqEtOS9MEHi/p9qj5X99A2kAgMYVepwvzrR0");
  expect(parsePrompt("ECDSA key fingerprint is SHA256:" + "A".repeat(43) + ".\nAre you sure you want to continue connecting (yes/no)? ", "box")).toMatchObject({ kind: "host-key", host: "box", keyType: "ECDSA" });
  expect(parsePrompt("lm@127.0.0.1's password: ", "box")).toMatchObject({ kind: "password", host: "lm@127.0.0.1" });
  expect(parsePrompt("(me@box) Password: ", "box")).toMatchObject({ kind: "password", host: "me@box" });
  expect(parsePrompt("Password:", "box")).toMatchObject({ kind: "password", host: "box" });
  expect(parsePrompt("Enter passphrase for key '/Users/me/.ssh/id_ed25519': ", "box")).toMatchObject({ kind: "passphrase", keyFile: "/Users/me/.ssh/id_ed25519" });
  expect(parsePrompt("Verification code: ", "box")).toMatchObject({ kind: "code", text: "Verification code:" });
  expect(promptKey(parsePrompt("lm@h's password: ", "b"))).not.toBe(promptKey(parsePrompt("Enter passphrase for key '/k': ", "b")));
  // A host-key question with no fingerprint can't be trusted.
  expect(hostKeyAnswer(parsePrompt("Are you sure you want to continue connecting (yes/no)? ", "b"))).toBeUndefined();
});

test("interactive masters ask through LM's askpass; everything else stays in BatchMode; per-machine key and jump host", () => {
  const record = { ...new MachineStore(temp()).add("me@10.0.0.5:2222", "lab"), ssh: { identityFile: "/k/lm_ed25519", proxyJump: "bastion" } };
  const saved = process.env.LM_SSH_CONFIG;
  delete process.env.LM_SSH_CONFIG;
  try {
    const batch = sshArgs(record, "/tmp/c.ssh");
    expect(batch).toContain("BatchMode=yes");
    expect(batch.join(" ")).toContain("-o IdentityFile=/k/lm_ed25519 -J bastion -p 2222 -l me -- 10.0.0.5");
    const asking = sshArgs(record, "/tmp/c.ssh", [], { interactive: true });
    expect(asking).toContain("BatchMode=no");
    expect(asking.join(" ")).not.toMatch(/StrictHostKeyChecking|UserKnownHostsFile/);
    const root = temp();
    const env = askpassEnv(root, "/tmp/x.sock");
    expect(env).toMatchObject({ SSH_ASKPASS_REQUIRE: "force", LM_ASKPASS_SOCK: "/tmp/x.sock" });
    expect(statSync(env.SSH_ASKPASS!).mode & 0o777).toBe(0o700);
    expect(readFileSync(env.SSH_ASKPASS!, "utf8")).toContain("askpass.ts");
  } finally {
    if (saved === undefined) delete process.env.LM_SSH_CONFIG; else process.env.LM_SSH_CONFIG = saved;
  }
  // Plain messages with in-app fixes.
  expect(classify("Host key verification failed.")).toMatchObject({ code: "host_key_unknown", fix: "trust-host-key" });
  expect(classify("@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@")).toMatchObject({ code: "host_key_changed", fix: "replace-host-key" });
  expect(classify("ssh: Could not resolve hostname nope: x")).toMatchObject({ code: "unreachable", fix: "edit-machine" });
  expect(classify("ssh: connect to host box port 22: Connection refused").message).toContain("isn't accepting SSH connections");
});

test("a changed host key names the saved and the offered fingerprints and the exact fix", () => {
  const dir = temp();
  const kh = join(dir, "known_hosts");
  const key = Bun.spawnSync(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", join(dir, "k")]);
  expect(key.exitCode).toBe(0);
  const pub = readFileSync(join(dir, "k.pub"), "utf8").trim().split(" ");
  writeFileSync(kh, "[127.0.0.1]:2241 " + pub[0] + " " + pub[1] + "\n");
  const old = fingerprintOf("[127.0.0.1]:2241 " + pub[0] + " " + pub[1])[0]!.fingerprint;
  const record = { ...new MachineStore(temp()).add("lm@127.0.0.1:2241", "box") };
  const stderr = "@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@\n@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @\n" +
    "The fingerprint for the ED25519 key sent by the remote host is\nSHA256:5aiMVRl4AGB3g7/f8kPgJ5OK9JME4CbWyPwQg1RphZ0.\nPlease contact your system administrator.\n" +
    "Offending ED25519 key in " + kh + ":1\nHost key for [127.0.0.1]:2241 has changed and you have requested strict checking.\nHost key verification failed.\n";
  const change = hostKeyChange(stderr, record)!;
  expect(change).toMatchObject({ host: "[127.0.0.1]:2241", keyType: "ED25519", fingerprint: "SHA256:5aiMVRl4AGB3g7/f8kPgJ5OK9JME4CbWyPwQg1RphZ0", knownHostsFile: kh,
    previous: [{ keyType: "ED25519", fingerprint: old, file: kh, line: 1 }] });
  expect(replaceCommand(change)).toBe("ssh-keygen -R '[127.0.0.1]:2241' -f '" + kh + "'");
});

test("ssh config hosts: concrete Host words from the file and its Include files, patterns left out", () => {
  const dir = temp();
  mkdirSync(join(dir, "conf.d"));
  writeFileSync(join(dir, "conf.d", "work"), "Host work-box\n  HostName 10.1.2.3\n  User me\n  Port 2200\n");
  writeFileSync(join(dir, "config"), "Include " + join(dir, "conf.d", "*") + "\nHost devbox lab-*\n  HostName dev.example.com\nHost=quoted\nHost *\n  ServerAliveInterval 5\nMatch host x\n  User y\nHost !neg ok2\n");
  expect(configHosts(join(dir, "config")).map((h) => h.alias)).toEqual(["work-box", "devbox", "quoted", "ok2"]);
  const saved = process.env.LM_SSH_CONFIG;
  process.env.LM_SSH_CONFIG = join(dir, "config");
  try {
    const store = new MachineStore(temp());
    const devbox = store.add("devbox");
    const hosts = listHosts(store.list());
    expect(hosts.find((h) => h.alias === "work-box")).toMatchObject({ hostName: "10.1.2.3", user: "me", port: 2200, file: join(dir, "conf.d", "work") });
    expect(hosts.find((h) => h.alias === "devbox")).toMatchObject({ hostName: "dev.example.com", saved: devbox.id });
  } finally {
    if (saved === undefined) delete process.env.LM_SSH_CONFIG; else process.env.LM_SSH_CONFIG = saved;
  }
});

test("writing a Host block needs a new alias, backs the config up and never rewrites existing blocks", () => {
  const dir = temp();
  const file = join(dir, "config");
  const before = "Host devbox\n  HostName dev.example.com\n";
  writeFileSync(file, before);
  const saved = process.env.LM_SSH_CONFIG;
  process.env.LM_SSH_CONFIG = file;
  try {
    const store = new MachineStore(temp());
    const lab = store.add("me@10.0.0.5:2222", "lab", new Date(), { identityFile: "/k/lm_ed25519" });
    const r = writeHostBlock("lab", lab, new Date("2026-12-23T00:00:00Z"));
    expect(readFileSync(r.backup!, "utf8")).toBe(before);
    const after = readFileSync(file, "utf8");
    expect(after.startsWith(before)).toBe(true);
    expect(after).toContain("Host lab\n  HostName 10.0.0.5\n  User me\n  Port 2222\n  IdentityFile \"/k/lm_ed25519\"");
    expect(code(() => writeHostBlock("devbox", lab))).toBe("duplicate");
    expect(code(() => writeHostBlock("lab", lab))).toBe("duplicate");
    expect(readFileSync(file, "utf8")).toBe(after);
    // A config LM creates is private.
    process.env.LM_SSH_CONFIG = join(dir, "new", "config");
    writeHostBlock("lab", lab);
    expect(statSync(join(dir, "new", "config")).mode & 0o777).toBe(0o600);
  } finally {
    if (saved === undefined) delete process.env.LM_SSH_CONFIG; else process.env.LM_SSH_CONFIG = saved;
  }
});

test("keys: public parts only, passphrase detected, LM's own key created only on request and kept", () => {
  const home = temp();
  const saved = process.env.HOME;
  process.env.HOME = home;
  try {
    // Never the owner's ~/.ssh: stop here unless LM's notion of home is the scratch one.
    if (keysHome() !== home || sshDir() !== join(home, ".ssh")) throw new Error("keys would not use the scratch HOME");
    expect(listKeys()).toEqual({ keys: [], suggested: null });
    mkdirSync(join(home, ".ssh"), { mode: 0o700 });
    expect(Bun.spawnSync(["ssh-keygen", "-q", "-t", "ed25519", "-N", "secret-pass", "-C", "mine", "-f", join(home, ".ssh", "id_ed25519")]).exitCode).toBe(0);
    let r = listKeys();
    expect(r.keys).toMatchObject([{ path: join(home, ".ssh", "id_ed25519"), type: "ED25519", encrypted: true, lm: false, comment: "mine" }]);
    expect(r.keys[0]!.publicKey).toStartWith("ssh-ed25519 ");
    expect(JSON.stringify(r)).not.toContain("PRIVATE");
    const lm = createKey();
    expect(lm).toMatchObject({ path: join(home, ".ssh", "lm_ed25519"), encrypted: false, lm: true });
    expect(statSync(lm.path).mode & 0o777).toBe(0o600);
    expect(createKey().fingerprint).toBe(lm.fingerprint);
    r = listKeys();
    expect(r.keys.map((k) => k.lm)).toEqual([true, false]);
    expect(r.suggested).toBe(lm.path);
  } finally { process.env.HOME = saved; }
});

test("saved machines keep their key and jump host; edit renames without changing the id", () => {
  const store = new MachineStore(temp());
  const bastion = store.add("me@bastion.example.com", "Bastion");
  const lab = store.add("me@10.0.0.5:2222", "Lab", new Date(), { identityFile: "/k/lm_ed25519", proxyJump: "bastion" });
  // A saved machine as the jump host becomes its target.
  expect(lab.ssh).toEqual({ identityFile: "/k/lm_ed25519", proxyJump: bastion.target });
  expect(code(() => store.add("me@10.0.0.6", "x", new Date(), { identityFile: "relative/key" }))).toBe("invalid_request");
  expect(code(() => store.add("me@10.0.0.6", "y", new Date(), { proxyJump: "-oProxyCommand=x" }))).toBe("invalid_target");
  const edited = store.edit("lab", { name: "Lab 2", target: "me@10.0.0.7", identityFile: null, proxyJump: "jump.example.com" });
  expect(edited).toMatchObject({ id: "lab", name: "Lab 2", target: "me@10.0.0.7", ssh: { proxyJump: "jump.example.com" } });
  expect(edited.ssh?.identityFile).toBeUndefined();
  expect(code(() => store.edit("lab", { proxyJump: "lab" }))).toBe("invalid_request");
  expect(code(() => store.edit("lab", { name: "bastion" }))).toBe("duplicate");
  expect(store.get("Lab 2").id).toBe("lab");
});

test("the web app's project list keeps projects on saved machines beside local ones", () => {
  const state = temp();
  writeFileSync(join(state, "machines.json"), JSON.stringify({ version: 1, machines: [{ id: "lab" }] }));
  listRemoteProject("demo — Lab", "lab", "/home/me/demo", state);
  listRemoteProject("demo — Lab", "lab", "/home/me/demo", state);
  listRemoteProject("old — Gone", "gone", "/x", state);
  const project = temp();
  listProject(project, true, state);
  const list = JSON.parse(readFileSync(join(state, "web", "projects.json"), "utf8"));
  expect(list).toEqual({ [project.split("/").pop()!]: project, "demo — Lab": { machine: "lab", path: "/home/me/demo" } });
  expect(remoteProjectId("lab", "/home/me/demo")).toMatch(/^[0-9a-f]{64}$/);
  expect(remoteProjectId("lab", "/home/me/demo")).not.toBe(remoteProjectId("lab2", "/home/me/demo"));
});

// Mode 000 stops everyone but root.
const unreadable = process.getuid?.() === 0 ? [] : ["no permission"];
for (const how of [...unreadable, "cut in half", "empty", "not a list"])
  for (const broken of ["web/projects.json", "machines.json"])
    test("a project list that can't be known is never written over: " + broken + ", " + how, () => {
      const state = temp(), first = temp(), added = temp(), list = join(state, "web", "projects.json"), file = join(state, broken);
      mkdirSync(join(state, "servers"));
      writeFileSync(join(state, "servers", workspaceId(first) + ".json"), "{}");
      writeFileSync(join(state, "machines.json"), JSON.stringify({ version: 1, machines: [{ id: "lab" }] }));
      listProject(first, false, state);
      listRemoteProject("demo — Lab", "lab", "/home/me/demo", state);
      const good = readFileSync(file, "utf8"), saved = readFileSync(list, "utf8");
      if (how === "no permission") chmodSync(file, 0);
      else writeFileSync(file, how === "cut in half" ? good.slice(0, good.length / 2) : how === "empty" ? "" : "[]");
      const bytes = () => { chmodSync(file, 0o600); const now = readFileSync(file, "utf8"); if (how === "no permission") chmodSync(file, 0); return now; };
      const before = bytes();
      const writes = [() => listProject(added, false, state), () => listProject(added, true, state),
        // Adding a project on a machine doesn't read the saved machines.
        ...(broken === "machines.json" ? [] : [() => listRemoteProject("new — Lab", "lab", "/home/me/new", state)])];
      for (const write of writes) {
        expect(write).toThrow(file);
        expect(bytes()).toBe(before);
        if (broken === "machines.json") expect(readFileSync(list, "utf8")).toBe(saved);
      }
      // Once the file is good again, nothing is missing.
      chmodSync(file, 0o600);
      writeFileSync(file, good);
      listProject(added, false, state);
      expect(Object.values(JSON.parse(readFileSync(list, "utf8")))).toEqual([first, added, { machine: "lab", path: "/home/me/demo" }]);
    });

test("a project list or saved machines that don't exist count as empty, and broken machines matter only to a list that names one", () => {
  const state = temp(), a = temp(), b = temp(), list = () => JSON.parse(readFileSync(join(state, "web", "projects.json"), "utf8"));
  mkdirSync(join(state, "servers"));
  writeFileSync(join(state, "servers", workspaceId(a) + ".json"), "{}");
  expect(existsSync(join(state, "web"))).toBe(false);
  listProject(a, false, state);
  expect(Object.values(list())).toEqual([a]);
  writeFileSync(join(state, "machines.json"), "{");
  listProject(b, false, state);
  expect(Object.values(list())).toEqual([a, b]);
  // No saved machines at all: a project on one has nothing to reach it.
  rmSync(join(state, "machines.json"));
  listRemoteProject("demo — Lab", "lab", "/home/me/demo", state);
  listProject(a, false, state);
  expect(Object.values(list())).toEqual([a]);
});

// ------------------------------------------------------------------ proxy

test("the web proxy presents the remote UI's own Host and Origin, only for its own origin, and marks requests remote", async () => {
  const seen: Record<string, string | null>[] = [];
  const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req) {
    seen.push({ host: req.headers.get("host"), origin: req.headers.get("origin"), remote: req.headers.get("x-loxomi-remote"), path: new URL(req.url).pathname });
    if (new URL(req.url).pathname === "/go") return new Response(null, { status: 307, headers: { location: "http://127.0.0.1:3410/there" } });
    return new Response("ok " + req.method, { headers: { "x-test": "1" } });
  } });
  stops.push(() => upstream.stop(true));
  const proxy = new WebProxy("box").start(0);
  stops.push(() => proxy.stop());
  const base = proxy.origin;
  // No tunnel yet: a 502 that says so, on the port the URL already names.
  const early = await fetch(base + "/");
  expect(early.status).toBe(502);
  expect(await early.text()).toContain("reconnecting");
  proxy.upstreamPort = upstream.port!;
  const own = await fetch(base + "/api/factory", { method: "POST", body: "{}", headers: { origin: base } });
  expect(await own.text()).toBe("ok POST");
  expect(own.headers.get("x-test")).toBe("1");
  expect(seen.at(-1)).toEqual({ host: "127.0.0.1:3410", origin: "http://127.0.0.1:3410", remote: "1", path: "/api/factory" });
  await fetch(base + "/api/factory", { method: "POST", body: "{}", headers: { origin: "http://evil.example" } });
  expect(seen.at(-1)!.origin).toBe("http://evil.example");
  const moved = await fetch(base + "/go", { redirect: "manual" });
  expect(moved.headers.get("location")).toBe(base + "/there");
  const wrongHost = await fetch(base + "/", { headers: { host: "attacker.example:80" } });
  expect(wrongHost.status).toBe(421);
  proxy.upstreamPort = 1;
  expect((await fetch(base + "/")).status).toBe(502);
});

// ------------------------------------------------------------------ projects

test("project status counts work, approvals and questions from each host; a silent host is offline", async () => {
  const root = temp();
  mkdirSync(join(root, "servers"), { mode: 0o700 });
  const a = "a".repeat(64), b = "b".repeat(64);
  writeFileSync(join(root, "servers", a + ".json"), JSON.stringify({ base: "http://127.0.0.1:1111", token: "ta", root: "/work/alpha" }), { mode: 0o600 });
  writeFileSync(join(root, "servers", b + ".json"), JSON.stringify({ base: "http://127.0.0.1:2222", token: "tb" }), { mode: 0o600 });
  writeFileSync(join(root, "servers", "c".repeat(64) + ".json"), JSON.stringify({ base: "http://evil.example", token: "x" }), { mode: 0o600 });
  const fetchJson = async (url: string, token: string) => {
    if (url.startsWith("http://127.0.0.1:2222")) throw new Error("refused");
    expect(token).toBe("ta");
    if (url.endsWith("/agents")) return [{ activity: { state: "working" } }, { activity: { state: "waiting_answer" } }, { activity: { state: "idle" } }];
    if (url.endsWith("/approvals/pending")) return { approvals: [{}, {}] };
    if (url.endsWith("/factories")) return { factories: [{ id: "f1" }] };
    if (url.endsWith("/factories/f1/tasks")) return { tasks: [{}, {}, {}] };
    throw new Error("unexpected " + url);
  };
  const list = await localProjects(root, "local", [], fetchJson);
  expect(list.map((p) => [p.id.slice(0, 1), p.online])).toEqual([["a", true], ["b", false]]);
  // The registration's root names the project only when it matches the id.
  expect(list[0]!.name).toBe("Project aaaaaaaa");
  expect(list[0]!.status).toEqual({ agents: 3, working: 1, waitingApproval: 0, waitingAnswer: 1, idle: 1, approvals: 2, needsYou: 3, openTasks: 3 });
  expect(list[1]!.detail).toContain("not answering");
  const reg: Registration = { id: a, base: "http://127.0.0.1:1111", token: "ta" };
  expect((await projectStatus(reg, 1000, fetchJson)).needsYou).toBe(3);
});

// ------------------------------------------------------------------ remote clients

function fakeMachines(root: string, calls: string[]) {
  const m = new Machines(root);
  m.store.add("box");
  const view = (id: string, state = "connected"): MachineView => ({ id, name: id, kind: id === "local" ? "local" : "ssh", state: state as MachineView["state"], detail: "", setupNeeded: false, projects: [] });
  Object.assign(m, {
    list: async (o: { machine?: string } = {}) => { calls.push("list:" + (o.machine ?? "*")); return o.machine ? [view(o.machine)] : [view("local"), view("box")]; },
    ensureLink: async (r: { id: string }, o: { setup?: boolean; pin?: boolean }) => { calls.push("link:" + r.id + ":" + JSON.stringify(o)); return {}; },
    disconnect: async (id: string, o: { stopRemote?: boolean }) => { calls.push("disconnect:" + id + ":" + !!o.stopRemote); return { stoppedRemote: !!o.stopRemote }; },
    hostFor: async (machine: string, project: string) => { calls.push("host:" + machine + ":" + project.slice(0, 4)); return { base: "http://127.0.0.1:5555", token: "remote-token" }; },
  });
  return m;
}

test("remote clients: machine ops, and target routing that keeps the bridge's body and reply", async () => {
  const root = temp();
  const calls: string[] = [];
  const machines = fakeMachines(root, calls);
  const dispatched: { body: Record<string, unknown>; workspace: string; host?: { base: string; token: string } }[] = [];
  const handle = remoteClients({
    machines,
    dispatch: (lookup) => async (body, workspace) => {
      dispatched.push({ body, workspace, ...(lookup ? { host: await lookup(workspace) } : {}) });
      return Response.json({ echoed: body.op });
    },
  });
  const gw = "1".repeat(64), remote = "2".repeat(64), other = "3".repeat(64);
  const signal = new AbortController().signal;
  const json = async (r: Response) => ({ status: r.status, body: await r.json() as Record<string, unknown> });

  expect(await json(await handle({ op: "machines", project: gw }, gw, signal))).toMatchObject({ status: 200, body: { machines: [{ id: "local" }, { id: "box" }] } });
  expect((await handle({ op: "machine-connect", project: gw, machine: "box" }, gw, signal)).status).toBe(202);
  expect((await handle({ op: "machine-setup", project: gw, machine: "box" }, gw, signal)).status).toBe(400);
  expect((await handle({ op: "machine-setup", project: gw, machine: "box", confirm: true }, gw, signal)).status).toBe(202);
  expect(await json(await handle({ op: "machine-disconnect", project: gw, machine: "box", stopRemote: true }, gw, signal))).toMatchObject({ status: 200, body: { machine: { id: "box" }, stoppedRemote: true } });
  expect(await json(await handle({ op: "machine-connect", project: gw, machine: "ghost" }, gw, signal))).toMatchObject({ status: 404, body: { code: "not_found" } });
  expect(calls).toContain('link:box:{"pin":true}');
  expect(calls).toContain('link:box:{"setup":true,"pin":true}');
  expect(calls).toContain("disconnect:box:true");

  // No target, and a target naming the gateway itself: exactly as before.
  await handle({ op: "directory", project: gw }, gw, signal);
  await handle({ op: "directory", project: gw, target: { machine: "local", project: gw } }, gw, signal);
  expect(dispatched.slice(-2).map((d) => [d.workspace, d.body.project, "target" in d.body, d.host])).toEqual([[gw, gw, false, undefined], [gw, gw, false, undefined]]);
  // Another project on this Mac.
  await handle({ op: "send", project: gw, session: "s", text: "hi", target: { machine: "local", project: other } }, gw, signal);
  expect(dispatched.at(-1)).toMatchObject({ workspace: other, body: { op: "send", project: other, session: "s", text: "hi" } });
  // A project on an SSH machine: the host comes from the machine's link.
  const routed = await json(await handle({ op: "events", project: gw, session: "s", target: { machine: "box", project: remote } }, gw, signal));
  expect(routed).toEqual({ status: 200, body: { echoed: "events" } });
  expect(dispatched.at(-1)).toMatchObject({ workspace: remote, body: { op: "events", project: remote }, host: { base: "http://127.0.0.1:5555", token: "remote-token" } });
  expect("target" in dispatched.at(-1)!.body).toBe(false);
  expect(await json(await handle({ op: "directory", project: gw, target: { machine: "box", project: "x" } }, gw, signal))).toMatchObject({ status: 400, body: { code: "invalid_request" } });
});

test("POST /factory on the host: owner bearer only, project defaults to the host's own", async () => {
  const own = "4".repeat(64);
  const got: [Record<string, unknown>, string][] = [];
  const route = factoryRoute(own, async (body, workspace) => { got.push([body, workspace]); return Response.json({ ok: true }); });
  const server = new HarnessServer({
    owner: { kind: "user", id: "owner" }, ledger: new Ledger(":memory:"), broker: new CapabilityBroker(), port: 0,
    makeLoop() { throw new Error("no loops"); }, factory: route,
  });
  const { url } = server.start();
  stops.push(() => server.stop());
  const post = (body: unknown, token?: string) => fetch(url + "/factory", { method: "POST", body: JSON.stringify(body),
    headers: { "content-type": "application/json", ...(token ? { authorization: "Bearer " + token } : {}) } });
  expect((await post({ op: "machines" })).status).toBe(403);
  expect((await post({ op: "machines" }, "wrong")).status).toBe(403);
  expect((await post({ op: "machines" }, server.ownerToken)).status).toBe(200);
  expect(got.at(-1)).toEqual([{ op: "machines", project: own }, own]);
  const other = "5".repeat(64);
  await post({ op: "directory", project: other }, server.ownerToken);
  expect(got.at(-1)![1]).toBe(other);
  expect((await post({ op: "directory", project: "../x" }, server.ownerToken)).status).toBe(400);
  expect((await fetch(url + "/factory", { headers: { authorization: "Bearer " + server.ownerToken } })).status).toBe(405);
});

// ------------------------------------------------------------------ link status and Linux inspection

test("a link's status file reports a dead link as disconnected and keeps its last error", () => {
  const root = temp();
  const paths = linkPaths(root, "box");
  mkdirSync(paths.dir, { recursive: true });
  const lastError = { code: "unreachable", message: "gone", at: new Date().toISOString() };
  writeFileSync(paths.status, JSON.stringify({ version: 1, machine: "box", pid: 2 ** 22 + 12345, state: "connected", detail: "x", since: "", open: [{}], pinned: true, holders: 1, updatedAt: "", lastError }));
  expect(readStatus(root, "box")).toMatchObject({ state: "disconnected", open: [], holders: 0, lastError });
  expect(paths.ssh.length).toBeLessThan(root.length + 40);
});

test("Linux listeners come from /proc/net, since lsof skips next dev's server process", () => {
  const v4 = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n" +
    "   0: 0100007F:0D52 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1001        0 16052 1 0 100 0 0 10 0\n" +
    "   1: 0100007F:0D52 0100007F:9C40 01 00000000:00000000 00:00000000 00000000  1001        0 16053 1 0 100 0 0 10 0\n";
  const v6 = "  sl  local_address remote_address st tx_queue rx_queue tr tm->when retrnsmt uid timeout inode\n" +
    "   0: 00000000000000000000000001000000:0D52 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000 0 0 14770 1 0\n";
  expect([...parseProcNet(v4, 3410, false)]).toEqual([["16052", "127.0.0.1:3410"]]);
  expect([...parseProcNet(v6, 3410, true)]).toEqual([["14770", "[::1]:3410"]]);
  expect(parseProcNet(v4, 22, false).size).toBe(0);
});

// ------------------------------------------------------------------ LM.app's built-in LM

test("setup installs the built-in LM's own commit from the sources it carries; a checkout or a plain folder has none", () => {
  const root = temp(), commit = "a1".repeat(20);
  expect(bundledSource(root)).toBeUndefined();
  expect(() => localCommit(root)).toThrow("no commit to install");
  // An install on an SSH machine has the marker but no sources, so it is no source for another machine.
  writeFileSync(join(root, ".lm-commit"), commit + "\n");
  expect(bundledSource(root)).toBeUndefined();
  writeFileSync(join(root, "lm-source.tar"), "tar");
  expect(bundledSource(root)).toEqual({ commit, tar: join(root, "lm-source.tar") });
  expect(localCommit(root)).toBe(commit);
  writeFileSync(join(root, ".lm-commit"), "not a commit\n");
  expect(bundledSource(root)).toBeUndefined();
});

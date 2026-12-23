// Stands in for `loxomi machines … --json` (contract v1 with the task 120 additions,
// packages/cli/src/machines/contract.ts) in unit tests and UI runs before the real CLI is there.
// State lives in FAKE_STATE (default $HOME/.fake-machines.json), so a second command sees what the
// first one did: a trusted host key, an installed key, LM set up.
//
// A machine added here starts "bare": unknown host key, password-only login (FAKE_PASSWORD, default
// "pw-test"), no LM. FAKE_MODE=changed gives new machines a changed host key instead of an unknown one.
// The seeded machine "box" is ready (trusted, key login, LM installed). The fake never prints a secret.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const [, , cmd, sub, ...rest] = process.argv;
const out = (v: unknown) => process.stdout.write(JSON.stringify(v) + "\n");
if (cmd !== "machines") { console.log("usage:\n  loxomi [chat|serve|run]"); process.exit(1); }
const at = () => new Date().toISOString();
const mode = process.env.FAKE_MODE ?? "";
const HOME = process.env.HOME ?? "/tmp";
const PASSWORD = process.env.FAKE_PASSWORD ?? "pw-test";
const NEW_FP = "SHA256:" + "N".repeat(43);
const OLD_FP = "SHA256:" + "O".repeat(43);
const COMMIT = "c0ffee1234567890c0ffee1234567890c0ffee12";
const stateFile = process.env.FAKE_STATE ?? join(HOME, ".fake-machines.json");
const flag = (name: string) => rest.includes(name);
const value = (name: string) => { const i = rest.indexOf(name); return i >= 0 ? rest[i + 1] : undefined; };
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

type Rec = { id: string; name: string; target: string; address: unknown; addedAt: string; recentProjects: string[];
  ssh?: { identityFile?: string; proxyJump?: string; sshConfigHost?: string } };
type Key = { path: string; publicKey: string; type: string; bits: number; fingerprint: string; comment: string; encrypted: boolean; lm: boolean };
type State = { machines: Rec[]; hostKey: Record<string, "trusted" | "unknown" | "changed">; keyLogin: Record<string, string>;
  installed: Record<string, string>; connected: Record<string, number>; lastError: Record<string, unknown>; keys: Key[] };

const key = (name: string, lm = false): Key => ({ path: join(HOME, ".ssh", name), publicKey: `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA${name} me@mac`,
  type: "ED25519", bits: 256, fingerprint: "SHA256:" + sha(name).slice(0, 43), comment: "me@mac", encrypted: false, lm });

function load(): State {
  if (existsSync(stateFile)) return JSON.parse(readFileSync(stateFile, "utf8"));
  return { machines: [{ id: "box", name: "box", target: "me@box:22", address: { kind: "address", host: "box", user: "me", port: 22 }, addedAt: at(), recentProjects: [] }],
    hostKey: { box: "trusted" }, keyLogin: { box: join(HOME, ".ssh", "id_ed25519") }, installed: { box: COMMIT }, connected: {}, lastError: {},
    keys: [key("id_ed25519")] };
}
const st = load();
const save = () => writeFileSync(stateFile, JSON.stringify(st, null, 2));
const fail = (code: string, message: string, extra: object = {}, exit = 1): never => {
  out({ ok: false, error: { code, message, at: at(), ...extra } });
  process.exit(exit);
};
/** As the real store does: a saved machine chosen as the jump host is stored as its address. */
const jumpOf = (ref: string) => st.machines.find(x => x.id === ref.toLowerCase() || x.name.toLowerCase() === ref.toLowerCase())?.target ?? ref;
const find = (name?: string) => st.machines.find(m => m.id === name || m.name.toLowerCase() === name?.toLowerCase())
  ?? fail("not_found", `No machine named ${name}.`);
const alive = (pid?: number) => { if (!pid) return false; try { process.kill(pid, 0); return true; } catch { return false; } };
const check = (id: string) => {
  const installed = st.installed[id] ?? null;
  const steps = installed === COMMIT ? [] : [
    ...(installed ? [] : [{ id: "install-bun", description: "Copy Bun for Linux x64 from this Mac into ~/.loxomi/bun" }]),
    { id: "copy-lm", description: "Copy LM " + COMMIT.slice(0, 10) + " into ~/.loxomi/lm" },
    { id: "install-deps", description: "Install LM's dependencies there" },
    { id: "select", description: "Use the new version" }];
  return { machine: id, os: "Linux", arch: "x86_64", home: "/home/lm", tools: { bun: null, node: null, npm: null, tar: true, curl: false, unzip: false, gzip: true },
    diskFreeMb: 20480, bunTarget: "bun-linux-x64", lm: { localCommit: COMMIT, installedCommit: installed, current: installed === COMMIT },
    ready: installed === COMMIT, steps, blockers: [] };
};
const view = (m: Rec) => {
  const connected = alive(st.connected[m.id]);
  const installed = st.installed[m.id];
  return { id: m.id, name: m.name, kind: "ssh", target: m.target, state: connected ? "connected" : "disconnected", detail: "", setupNeeded: installed ? installed !== COMMIT : null,
    ...(st.lastError[m.id] ? { lastError: st.lastError[m.id] } : {}), projects: connected ? m.recentProjects.map(p => project(m.id, p)) : null,
    recentProjects: m.recentProjects, address: m.address, ...(m.ssh ? { ssh: m.ssh } : {}),
    ...(connected ? { login: st.keyLogin[m.id] ? "key" : "password" } : {}), ...(installed && installed !== COMMIT ? { updateAvailable: true } : {}),
    ...(installed ? { check: check(m.id) } : {}) };
};
const project = (machine: string, path: string) => ({ id: sha(path), machine, name: path.split("/").filter(Boolean).at(-1), path, online: true,
  status: { agents: 3, working: 0, waitingApproval: 0, waitingAnswer: 0, idle: 3, approvals: 0, needsYou: 0, openTasks: 0 } });

// ---------------------------------------------------------------- stdin answers (interactive commands)
const queue: unknown[] = [];
const waiters: ((v: unknown) => void)[] = [];
let eof = false;
function listen() {
  const rl = createInterface({ input: process.stdin });
  rl.on("line", line => { let v: unknown; try { v = JSON.parse(line); } catch { return; } const w = waiters.shift(); if (w) w(v); else queue.push(v); });
  rl.on("close", () => { eof = true; for (const w of waiters.splice(0)) w(null); });
}
const next = (): Promise<any> => queue.length ? Promise.resolve(queue.shift()) : eof ? Promise.resolve(null) : new Promise(r => waiters.push(r));

/** Log in like ssh would through LM's askpass: host key first, then a password unless a key works. */
async function auth(m: Rec, ev: (e: object) => void): Promise<{ login: "key" | "password" } | { error: Record<string, unknown> }> {
  const host = m.target;
  const hk = st.hostKey[m.id] ?? "unknown";
  const err = (code: string, message: string, extra: object = {}) => ({ error: { code, message, at: at(), ...extra } });
  if (hk === "changed") return err("host_key_changed", `The key of ${m.name} has changed since this Mac last connected. LM won't connect until you compare the keys.`, {
    fix: "replace-host-key", hostKey: { host, keyType: "ED25519", fingerprint: NEW_FP,
      previous: [{ keyType: "ED25519", fingerprint: OLD_FP, file: join(HOME, ".ssh", "known_hosts"), line: 1 }], knownHostsFile: join(HOME, ".ssh", "known_hosts") } });
  if (hk === "unknown") {
    ev({ type: "prompt", prompt: { id: "hk1", kind: "host-key", host, text: `The authenticity of host '${host}' can't be established.`, keyType: "ED25519", fingerprint: NEW_FP, at: at() } });
    const a = await next();
    if (!a || a.type === "cancel" || a.trust !== true) { ev({ type: "prompt-closed", id: "hk1", reason: "cancelled" }); return err("cancelled", "You didn't trust the computer's key, so LM didn't connect.", { fix: "retry" }); }
    ev({ type: "prompt-closed", id: "hk1", reason: "answered" });
    st.hostKey[m.id] = "trusted";
    save();
  }
  if (st.keyLogin[m.id]) return { login: "key" };
  for (let i = 0; i < 3; i++) {
    const id = "pw" + i;
    ev({ type: "prompt", prompt: { id, kind: "password", host, text: `${host}'s password:`, ...(i ? { retry: true } : {}), at: at() } });
    const a = await next();
    if (!a || a.type === "cancel") { ev({ type: "prompt-closed", id, reason: "cancelled" }); return err("cancelled", "You cancelled the password, so LM didn't connect.", { fix: "retry" }); }
    ev({ type: "prompt-closed", id, reason: "answered" });
    if (a.secret === PASSWORD) return { login: "password" };
  }
  return err("auth_failed", `${m.name} didn't accept the password.`, { fix: "retry" });
}

async function runSetup(m: Rec, ev: (e: object) => void) {
  for (const s of check(m.id).steps) {
    ev({ type: "setup", step: s.id, status: "running" });
    await new Promise(r => setTimeout(r, Number(process.env.FAKE_STEP_MS ?? 20)));
    ev({ type: "setup", step: s.id, status: "done" });
  }
  st.installed[m.id] = COMMIT;
  save();
}

async function installKey(m: Rec, a: { key?: string; create?: true }) {
  let k = a.create ? st.keys.find(x => x.lm) : st.keys.find(x => x.path === a.key);
  if (a.create && !k) { k = key("lm_ed25519", true); st.keys.push(k); }
  if (!k) return undefined;
  st.keyLogin[m.id] = k.path;
  m.ssh = { ...m.ssh, identityFile: k.path };
  save();
  return k;
}

switch (sub) {
  case "list":
    out({ ok: true, machines: [{ id: "local", name: "This Mac", kind: "local", state: "connected", detail: "", setupNeeded: false, projects: [] }, ...st.machines.map(view)] });
    break;
  case "hosts": {
    const hosts = JSON.parse(process.env.FAKE_HOSTS ?? "null") ?? [
      { alias: "lm-test", hostName: "127.0.0.1", user: "lm", port: 2231, file: join(HOME, ".ssh", "config") },
      { alias: "bastion", hostName: "10.0.0.1", user: "ops", file: join(HOME, ".ssh", "config") }];
    out({ ok: true, hosts: hosts.map((h: { alias: string }) => ({ ...h, ...(st.machines.some(m => m.target === h.alias) ? { saved: st.machines.find(m => m.target === h.alias)!.id } : {}) })) });
    break;
  }
  case "add": {
    const target = rest[0]!;
    if (target === "dup" || st.machines.some(m => m.target === target)) fail("duplicate", `A machine for ${target} exists.`);
    const name = value("--name") ?? target.replace(/^.*@/, "").replace(/:\d+$/, "");
    const id = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
    if (st.machines.some(m => m.id === id)) fail("duplicate", `A machine named ${name} exists.`);
    const address = /[@:]/.test(target) ? { kind: "address", host: target.replace(/^.*@/, "").replace(/:\d+$/, ""), ...(target.includes("@") ? { user: target.split("@")[0] } : {}),
      ...(/:\d+$/.test(target) ? { port: Number(target.split(":").at(-1)) } : {}) } : { kind: "alias", alias: target };
    const ssh = { ...(value("--identity-file") ? { identityFile: value("--identity-file") } : {}), ...(value("--jump") ? { proxyJump: jumpOf(value("--jump")!) } : {}),
      ...(flag("--write-ssh-config") ? { sshConfigHost: id } : {}) };
    const rec: Rec = { id, name, target, address, addedAt: at(), recentProjects: [], ...(Object.keys(ssh).length ? { ssh } : {}) };
    st.machines.push(rec);
    st.hostKey[id] = mode === "changed" ? "changed" : "unknown";
    save();
    out({ ok: true, machine: rec });
    break;
  }
  case "edit": {
    const m = find(rest[0]);
    if (value("--name")) m.name = value("--name")!;
    if (value("--target")) m.target = value("--target")!;
    if (value("--identity-file")) m.ssh = { ...m.ssh, identityFile: value("--identity-file") };
    if (flag("--no-identity-file") && m.ssh) delete m.ssh.identityFile;
    if (value("--jump")) m.ssh = { ...m.ssh, proxyJump: jumpOf(value("--jump")!) };
    if (flag("--no-jump") && m.ssh) delete m.ssh.proxyJump;
    save();
    out({ ok: true, machine: m });
    break;
  }
  case "remove": {
    const m = find(rest[0]);
    st.machines = st.machines.filter(x => x !== m);
    save();
    out({ ok: true, removed: m.id });
    break;
  }
  case "disconnect":
    if (mode === "not-connected") fail("not_connected", "Not connected.");
    out({ ok: true, machine: { id: rest[0] } });
    break;
  case "projects": out({ ok: true, projects: find(rest[0]).recentProjects.map(p => project(rest[0]!, p)) }); break;
  case "check": out({ ok: true, check: check(find(rest[0]).id) }); break;
  case "keys": out({ ok: true, keys: st.keys, suggested: (st.keys.find(k => k.lm) ?? st.keys[0])?.path ?? null }); break;
  case "key-create": {
    if (!flag("--yes")) fail("invalid_request", "key-create needs --yes.", {}, 2);
    let k = st.keys.find(x => x.lm);
    if (!k) { k = key("lm_ed25519", true); st.keys.push(k); save(); }
    out({ ok: true, key: k });
    break;
  }
  case "trust": {
    const m = find(rest[0]);
    if (!flag("--yes")) { out({ ok: true, hostKey: { host: m.target, keyType: "ED25519", fingerprint: NEW_FP } }); break; }
    if (value("--fingerprint") !== NEW_FP) fail("host_key_unknown", "The computer offers a different key than the one you checked.");
    st.hostKey[m.id] = "trusted";
    save();
    out({ ok: true, hostKey: { host: m.target, keyType: "ED25519", fingerprint: NEW_FP }, trusted: true });
    break;
  }
  case "replace-host-key": {
    const m = find(rest[0]);
    if (!flag("--yes")) fail("invalid_request", "replace-host-key needs --yes.", {}, 2);
    if (value("--fingerprint") !== NEW_FP) fail("host_key_changed", "The computer offers a different key than the one you compared.");
    st.hostKey[m.id] = "trusted";
    delete st.lastError[m.id];
    save();
    out({ ok: true, backup: join(HOME, ".ssh", "known_hosts.lm-backup-1"), hostKey: { host: m.target, keyType: "ED25519", fingerprint: NEW_FP } });
    break;
  }
  case "test": case "setup": case "key-install": case "connect": {
    const m = find(rest[0]);
    const ev = (e: object) => out({ machine: m.id, ...e });
    if (!flag("--interactive")) fail("invalid_request", "This fake answers only --interactive.", {}, 2);
    listen();
    const a = await auth(m, ev);
    if ("error" in a) {
      st.lastError[m.id] = a.error;
      save();
      if (sub === "test") { out({ ok: true, test: { machine: m.id, state: "error", error: a.error } }); process.exit(0); }
      if (sub === "connect") { ev({ type: "step", step: "connect", status: "failed" }); ev({ type: "error", error: a.error, fatal: true }); process.exit(1); }
      fail(String(a.error.code), String(a.error.message), a.error);
    }
    delete st.lastError[m.id];
    save();
    const login = (a as { login: "key" | "password" }).login;
    if (sub === "test") { out({ ok: true, test: { machine: m.id, state: st.installed[m.id] === COMMIT ? "connected" : "setup-required", login, check: check(m.id) } }); process.exit(0); }
    if (sub === "setup") { await runSetup(m, ev); out({ ok: true, check: check(m.id) }); process.exit(0); }
    if (sub === "key-install") {
      const k = await installKey(m, flag("--create") ? { create: true } : { key: value("--key") });
      if (!k) fail("key_failed", "No such key on this Mac.");
      out({ ok: true, key: k, verified: true, machine: m });
      process.exit(0);
    }
    // connect
    const raw = rest[1]!;
    const path = raw.startsWith("~") ? "/home/lm" + raw.slice(1) : raw;
    ev({ type: "step", step: "connect", status: "running" });
    ev({ type: "state", state: "connecting", detail: "Connecting", at: at() });
    ev({ type: "step", step: "connect", status: "done" });
    ev({ type: "step", step: "check", status: "running" });
    ev({ type: "state", state: "checking", detail: "Checking", at: at() });
    ev({ type: "check", check: check(m.id) });
    ev({ type: "step", step: "check", status: "done" });
    if (st.installed[m.id] !== COMMIT) {
      ev({ type: "setup-required", check: check(m.id) });
      const answer = await next();
      if (!answer || answer.type !== "setup" || answer.confirm !== true) {
        ev({ type: "step", step: "setup", status: "failed" });
        ev({ type: "error", error: { code: "cancelled", message: "You didn't confirm the setup, so nothing changed on the computer.", at: at(), fix: "install-lm" }, fatal: true });
        process.exit(1);
      }
      ev({ type: "step", step: "setup", status: "running" });
      ev({ type: "state", state: "setting-up", detail: "Setting up", at: at() });
      await runSetup(m, ev);
      ev({ type: "step", step: "setup", status: "done" });
    } else ev({ type: "step", step: "setup", status: "skipped" });
    ev({ type: "step", step: "start", status: "running" });
    ev({ type: "step", step: "start", status: "done" });
    ev({ type: "step", step: "open", status: "running" });
    m.recentProjects = [path, ...m.recentProjects.filter(p => p !== path)];
    st.connected[m.id] = process.pid;
    save();
    ev({ type: "state", state: "connected", detail: "Connected", at: at() });
    const id = sha(path);
    const uiProject = sha("lm-machine\n" + m.id + "\n" + path);
    ev({ type: "step", step: "open", status: "done" });
    ev({ type: "ready", open: { machine: m.id, project: { id, path, name: path.split("/").filter(Boolean).at(-1) }, url: "", origin: "", localPort: 0,
      ui: "none", target: { machine: m.id, project: id }, uiProject } });
    if (login === "password") ev({ type: "key-login-offer", keys: st.keys, suggested: (st.keys.find(k => k.lm) ?? st.keys[0])?.path ?? null });
    const end = (reason: string) => { delete st.connected[m.id]; save(); ev({ type: "closed", reason, stoppedRemote: false }); process.exit(0); };
    process.on("SIGTERM", () => end("signal"));
    for (;;) {
      const line = await next();
      if (line === null) end("stdin");
      if (line?.type === "install-key") {
        ev({ type: "key-login", status: "running" });
        const k = await installKey(m, line);
        ev(k ? { type: "key-login", status: "done", key: k } : { type: "key-login", status: "failed", detail: "No such key on this Mac." });
      }
    }
  }
  default: fail("invalid_request", "?", {}, 2);
}

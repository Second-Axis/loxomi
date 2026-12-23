import { expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  checkJump, checkKeyFile, checkTarget, Link, Machines, MachineFailure, parseResult, remoteProjectId, testSummary,
  type ConnectionEvent, type MachinePrompt, type MachineTest, type Proc,
} from "../../src/machines";

const fixture = resolve(import.meta.dir, "../fixtures/fake-machines.ts");
const PASSWORD = "pw-unit-7f3a91";
function fakeCheckout() {
  const root = mkdtempSync(join(tmpdir(), "lm-desktop-machines-"));
  mkdirSync(join(root, "packages", "cli", "src"), { recursive: true });
  writeFileSync(join(root, "packages", "cli", "src", "main.ts"), "");
  writeFileSync(join(root, "loxomi"), `#!/bin/sh\nexec "${process.execPath}" "${fixture}" "$@"\n`);
  chmodSync(join(root, "loxomi"), 0o755);
  return root;
}
/** A fake CLI with its own HOME, so each test starts from the seeded state. */
function machines(mode = "", home = mkdtempSync(join(tmpdir(), "lm-desktop-home-"))) {
  const root = fakeCheckout();
  return new Machines(() => root, () => ({ PATH: process.env.PATH, HOME: home, FAKE_MODE: mode, FAKE_PASSWORD: PASSWORD, FAKE_STEP_MS: "1" }));
}
/** The next prompt the process shows that this test hasn't seen yet. */
const seenPrompts = new WeakMap<Proc, Set<string>>();
function nextPrompt(p: Proc): Promise<MachinePrompt> {
  const seen = seenPrompts.get(p) ?? new Set<string>();
  seenPrompts.set(p, seen);
  const take = (x: MachinePrompt) => { seen.add(x.id); return x; };
  const pending = [...p.prompts.values()].find(x => !seen.has(x.id));
  if (pending) return Promise.resolve(take(pending));
  return new Promise(done => { const off = p.on(e => { if (e.type === "prompt" && !seen.has(e.prompt.id)) { off(); done(take(e.prompt)); } }); });
}
const until = (p: Proc, type: ConnectionEvent["type"]) => new Promise<ConnectionEvent>(done => {
  const off = p.on(e => { if (e.type === type) { off(); done(e); } });
});

test("list, add with options, edit, remove through the JSON CLI; a refusal keeps its contract code", async () => {
  const m = machines();
  expect((await m.list()).map(x => [x.id, x.kind])).toEqual([["local", "local"], ["box", "ssh"]]);
  const added = await m.add("lm@10.0.0.5:2222", { name: "Lab", identityFile: "/tmp/k/id_test", jump: "box", writeSshConfig: true });
  expect(added).toMatchObject({ id: "lab", name: "Lab", target: "lm@10.0.0.5:2222", ssh: { identityFile: "/tmp/k/id_test", proxyJump: "me@box:22", sshConfigHost: "lab" } });
  const edited = await m.edit("lab", { name: "Lab 2", identityFile: null, jump: null });
  expect(edited.name).toBe("Lab 2");
  expect(edited.ssh?.identityFile).toBeUndefined();
  expect(edited.ssh?.proxyJump).toBeUndefined();
  const view = (await m.list()).find(x => x.id === "lab")!;
  expect(view.address).toEqual({ kind: "address", host: "10.0.0.5", user: "lm", port: 2222 });
  await m.remove("lab");
  const dup = await m.add("dup").catch(e => e);
  expect(dup).toBeInstanceOf(MachineFailure);
  expect((dup as MachineFailure).error.code).toBe("duplicate");
  // Stopping LM there tolerates a machine that isn't connected.
  await machines("not-connected").disconnect("box", true);
  await machines().disconnect("box", true);
});

test("owner input is checked with the contract's parser before anything runs", () => {
  expect(checkTarget(" me@box:2222 ")).toBe("me@box:2222");
  for (const bad of ["-oProxyCommand=x", "a b", "me@", "host:99999", ""]) expect(() => checkTarget(bad)).toThrow();
  expect(checkJump("bastion")).toBe("bastion");
  expect(checkJump("ops@10.0.0.1:22")).toBe("ops@10.0.0.1:22");
  expect(() => checkJump("-J evil")).toThrow();
  expect(checkKeyFile("/Users/me/.ssh/id_ed25519")).toBe("/Users/me/.ssh/id_ed25519");
  for (const bad of ["id_ed25519", "/a\nb", "-i/x"]) expect(() => checkKeyFile(bad)).toThrow();
});

test("an older checkout without `lm machines` says so plainly", () => {
  expect(() => parseResult({ code: 1, stdout: "usage:\n  loxomi [chat|serve|run]\n", stderr: "" })).toThrow("no `lm machines` command");
});

test("ssh config hosts and keys; LM's key only through key-create", async () => {
  const m = machines();
  expect((await m.hosts()).map(h => h.alias)).toEqual(["lm-test", "bastion"]);
  const before = await m.keys();
  expect(before.keys.map(k => k.lm)).toEqual([false]);
  expect(before.suggested).toBe(before.keys[0]!.path);
  const created = await m.keyCreate();
  expect(created).toMatchObject({ lm: true, type: "ED25519" });
  expect((await m.keys()).keys.length).toBe(2);
});

test("connect, guided: host key trusted, password asked once (a wrong one asked again), setup confirmed in the same process, project ready, key login offered and set up", async () => {
  const home = mkdtempSync(join(tmpdir(), "lm-desktop-home-"));
  const m = machines("", home);
  await m.add("lm-test", { name: "Lab" });
  const link = m.connect("lab", "~/projects/demo");
  const seen: string[] = [];
  link.on(e => seen.push(e.type === "step" ? `step:${e.step}:${e.status}` : e.type));
  // The process was started with no secret in argv, and asks over stdout.
  const argv = (link as unknown as { child: { spawnargs: string[] } }).child.spawnargs;
  expect(argv.slice(-7)).toEqual(["connect", "lab", "~/projects/demo", "--json", "--interactive", "--ui", "none"]);

  const hk = await nextPrompt(link);
  expect(hk).toMatchObject({ kind: "host-key", keyType: "ED25519" });
  expect(hk.fingerprint).toMatch(/^SHA256:/);
  // Only Trust answers a host-key question; a secret doesn't.
  expect(link.send({ type: "answer", id: hk.id, secret: "x" })).toBe(false);
  expect(link.send({ type: "answer", id: hk.id, trust: true })).toBe(true);

  const pw = await nextPrompt(link);
  expect(pw.kind).toBe("password");
  expect(link.send({ type: "answer", id: pw.id, trust: true })).toBe(false);
  expect(link.send({ type: "answer", id: "nope", secret: PASSWORD })).toBe(false);
  link.send({ type: "answer", id: pw.id, secret: "wrong" });
  const again = await nextPrompt(link);
  expect(again.retry).toBe(true);
  link.send({ type: "answer", id: again.id, secret: PASSWORD });

  await until(link, "setup-required");
  expect(link.setupPlan?.steps.map(s => s.id)).toEqual(["install-bun", "copy-lm", "install-deps", "select"]);
  expect(link.send({ type: "setup", confirm: true })).toBe(true);
  expect(link.send({ type: "setup", confirm: true })).toBe(false); // answered once
  const open = await link.ready();
  expect(open.project.path).toBe("/home/lm/projects/demo");
  expect(link.uiProject()).toBe(remoteProjectId("lab", "/home/lm/projects/demo"));
  expect(link.steps).toMatchObject({ connect: { status: "done" }, check: { status: "done" }, setup: { status: "done" }, start: { status: "done" }, open: { status: "done" } });
  expect(link.setupSteps.map(s => s.status)).toEqual(["done", "done", "done", "done"]);

  if (!link.keyOffer) await until(link, "key-login-offer");
  expect(link.keyOffer?.keys.length).toBe(1);
  link.send({ type: "install-key", create: true });
  await new Promise<void>(done => { const off = link.on(e => { if (e.type === "key-login" && e.status === "done") { off(); done(); } }); });
  expect(link.keyLogin?.key?.lm).toBe(true);
  expect(link.keyOffer).toBeUndefined();
  // Nothing the link keeps holds the password.
  expect(JSON.stringify({ ...link, child: undefined, listeners: undefined })).not.toContain(PASSWORD);
  expect((await link.close()).code).toBe(0);
  expect(seen).toContain("step:setup:done");

  // A second connect needs no answers: key login, LM installed, setup skipped, no offer.
  const second = m.connect("lab", "~/projects/demo");
  const prompts: string[] = [];
  second.on(e => { if (e.type === "prompt" || e.type === "setup-required" || e.type === "key-login-offer") prompts.push(e.type); });
  await second.ready();
  await new Promise(r => setTimeout(r, 150));
  expect(prompts).toEqual([]);
  expect(second.steps.setup?.status).toBe("skipped");
  await second.close();
});

test("connect: a cancelled host key ends with `cancelled` and a retry fix; relative paths are refused", async () => {
  const m = machines();
  await m.add("lm-test", { name: "Lab" });
  const link = m.connect("lab", "/p");
  const hk = await nextPrompt(link);
  expect(link.send({ type: "cancel", id: hk.id })).toBe(true);
  const err = await link.ready().catch(e => e) as MachineFailure;
  expect(err.error).toMatchObject({ code: "cancelled", fix: "retry" });
  expect(link.prompts.size).toBe(0);
  expect(link.live).toBe(false);
  expect(() => m.connect("lab", "proj")).toThrow("full path");
});

test("changed host key: refused with both fingerprints until replace-host-key, then connect works", async () => {
  const m = machines("changed");
  await m.add("lm-test", { name: "Lab" });
  const err = await m.connect("lab", "/p").ready().catch(e => e) as MachineFailure;
  expect(err.error.code).toBe("host_key_changed");
  expect(err.error.fix).toBe("replace-host-key");
  const change = err.error.hostKey!;
  expect(change.previous[0]!.fingerprint).not.toBe(change.fingerprint);
  expect((await m.list()).find(x => x.id === "lab")?.lastError?.code).toBe("host_key_changed");
  // A fingerprint that isn't the offered one is refused.
  await expect(m.replaceHostKey("lab", "SHA256:" + "X".repeat(43))).rejects.toThrow();
  expect((await m.replaceHostKey("lab", change.fingerprint)).backup).toContain("known_hosts");
  const link = m.connect("lab", "/p");
  const p = await nextPrompt(link);
  expect(p.kind).toBe("password");
  await link.close();
});

test("test, setup and key-install run as interactive processes with one result line", async () => {
  const m = machines();
  await m.add("lm-test", { name: "Lab" });
  const t = m.test("lab");
  const hk = await nextPrompt(t);
  t.send({ type: "answer", id: hk.id, trust: true });
  const tpw = await nextPrompt(t);
  t.send({ type: "answer", id: tpw.id, secret: PASSWORD });
  const end = await t.ended;
  expect(end.code).toBe(0);
  const result = end.result?.test as MachineTest;
  expect(result).toMatchObject({ state: "setup-required", login: "password" });
  expect(testSummary(result, "Lab")).toBe("Reached Lab with a password. LM isn't installed there yet.");

  const ki = m.keyInstall("lab", { path: join((await m.keys()).keys[0]!.path) });
  const pw = await nextPrompt(ki);
  ki.send({ type: "answer", id: pw.id, secret: PASSWORD });
  const kEnd = await ki.ended;
  expect(kEnd.result).toMatchObject({ ok: true, verified: true });

  const s = m.setup("lab");
  const sEnd = await s.ended;
  expect(sEnd.code).toBe(0);
  expect(s.setupSteps.map(x => x.status)).toEqual(["done", "done", "done", "done"]);
  expect(s.prompts.size).toBe(0); // key login: no password this time
  const after = m.test("lab");
  expect(((await after.ended).result?.test as MachineTest).state).toBe("connected");
});

test("trust: fetches the offered key, records it only with that fingerprint", async () => {
  const m = machines();
  await m.add("lm-test", { name: "Lab" });
  const key = await m.trustFetch("lab");
  expect(key.fingerprint).toMatch(/^SHA256:/);
  await expect(m.trust("lab", "not-a-fingerprint")).rejects.toThrow("SHA256");
  await m.trust("lab", key.fingerprint);
  const link = m.connect("lab", "/p");
  expect((await nextPrompt(link)).kind).toBe("password");
  await link.close();
});

test("Link: a process that ends without a result line still reports why", async () => {
  const m = machines();
  const link = m.connect("missing", "/p");
  const err = await link.ready().catch(e => e) as MachineFailure;
  expect(err.error.code).toBe("not_found");
  expect(link).toBeInstanceOf(Link);
});

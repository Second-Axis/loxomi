// A teammate's pairing across connector restarts (task 317): members.json holds only sealed bearers, the key is in the
// OS secret store (a fake here, never the real one), and every doubt means pairing again.
import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { StoredEnrollments, type Who } from "../src/enrollment";
import { scratch } from "./tmp";

const W1 = "a".repeat(64), W2 = "b".repeat(64), base = "http://127.0.0.1:4100", sig = new AbortController().signal;
const KABIR: Who = { member: "user:kabir@corp.example.com", sub: "sub-kabir" }, RIYA: Who = { member: "user:riya@corp.example.com", sub: "sub-riya" };
const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

function rig(o: { refuse?: "get" | "set"; hang?: true } = {}) {
  const dir = scratch("members-"), secrets = new Map<string, string>(), log: string[] = [];
  dirs.push(dir);
  const fail = { on: o.refuse, hang: o.hang ?? false }, clock = { now: 1_800_000_000_000 };
  const stuck = () => new Promise<never>(() => {}); // a keychain waiting for a person who isn't there
  const keys = {
    get: async (k: { service: string; name: string }) => { if (fail.hang) return stuck(); if (fail.on === "get") throw new Error("locked"); return secrets.get(k.service + "/" + k.name) ?? null; },
    set: async (k: { service: string; name: string; value: string }) => { if (fail.hang) return stuck(); if (fail.on === "set") throw new Error("locked"); secrets.set(k.service + "/" + k.name, k.value); },
  } as unknown as Pick<typeof Bun.secrets, "get" | "set">;
  let issued = 0;
  /** A connector process: a new one on the same folder and secret store is a restart. */
  const start = (who: Who = KABIR) => new StoredEnrollments(dir, { keys, log: e => log.push(e), now: () => clock.now, secretMs: 50,
    transport: (async () => Response.json({ token: "sah_" + String(++issued).padStart(32, "t"), principal: { kind: "user", id: who.member.slice(5) } })) as unknown as typeof fetch });
  const pair = async (e: StoredEnrollments, who: Who, w = W1) => { await e.enroll(who, w, "sau_code-code-code", base, sig); return (await e.bearer(who, w))!; };
  return { dir, path: join(dir, "members.json"), secrets, log, fail, clock, start, pair };
}

test("a pairing survives restarts; the file is private and never holds the bearer or the code", async () => {
  const r = rig(), first = r.start(), bearer = await r.pair(first, KABIR);
  const text = readFileSync(r.path, "utf8");
  expect(statSync(r.path).mode & 0o777).toBe(0o600);
  expect(text).not.toContain(bearer);
  expect(text).not.toContain("sau_");
  expect(text).not.toContain([...r.secrets.values()][0]!);
  for (let i = 0; i < 2; i++) expect(await r.start().bearer(KABIR, W1)).toBe(bearer);
  // Each workspace and each person is paired alone.
  expect(await r.start().bearer(KABIR, W2)).toBeNull();
  expect(await r.start().bearer(RIYA, W1)).toBeNull();
});

test("another Google account with the same email gets nothing, and ends the pairing for good", async () => {
  const r = rig();
  await r.pair(r.start(), KABIR);
  const again = r.start();
  expect(await again.bearer({ ...KABIR, sub: "sub-recreated" }, W1)).toBeNull();
  expect(await again.bearer(KABIR, W1)).toBeNull();
  await Bun.sleep(10);
  expect(await r.start().bearer(KABIR, W1)).toBeNull();
});

test("a pairing the host stopped honoring is gone after a restart too; the others stay", async () => {
  const r = rig(), one = r.start();
  await r.pair(one, KABIR);
  const two = r.start(RIYA), riya = await r.pair(two, RIYA);
  expect(await two.bearer(KABIR, W1)).not.toBeNull();
  two.invalidate(KABIR, W1);
  await Bun.sleep(10);
  expect(await r.start().bearer(KABIR, W1)).toBeNull();
  expect(await r.start().bearer(RIYA, W1)).toBe(riya);
  // The last one out removes the file.
  const last = r.start();
  await last.bearer(RIYA, W1);
  last.invalidate(RIYA, W1);
  await Bun.sleep(10);
  expect(existsSync(r.path)).toBe(false);
});

test("an edited row, a lost key or a readable file means pairing again, never someone else's sign-in", async () => {
  const r = rig();
  await r.pair(r.start(), KABIR);
  const kept = readFileSync(r.path, "utf8");
  // A row moved to another member or another Google account doesn't open.
  for (const [from, to] of [[KABIR.member, RIYA.member], [KABIR.sub, RIYA.sub]] as const) {
    writeFileSync(r.path, kept.replace(from, to));
    expect(await r.start().bearer(RIYA, W1)).toBeNull();
    expect(await r.start().bearer(KABIR, W1)).toBeNull();
  }
  writeFileSync(r.path, "not json");
  expect(await r.start().bearer(KABIR, W1)).toBeNull();
  writeFileSync(r.path, kept);
  chmodSync(r.path, 0o644);
  expect(await r.start().bearer(KABIR, W1)).toBeNull();
  chmodSync(r.path, 0o600);
  expect(await r.start().bearer(KABIR, W1)).not.toBeNull();
  r.secrets.clear();
  expect(await r.start().bearer(KABIR, W1)).toBeNull();
});

test("without the secret store a pairing works for this process only, and nothing is written", async () => {
  const r = rig({ refuse: "set" }), e = r.start(), bearer = await r.pair(e, KABIR);
  expect(await e.bearer(KABIR, W1)).toBe(bearer);
  expect(existsSync(r.path)).toBe(false);
  expect(r.log).toContain("members.not_stored");
  expect(r.log.join()).not.toContain(bearer);
});

test("a secret store that never answers doesn't hold up a member; the pairing works in this process", async () => {
  const r = rig({ hang: true }), e = r.start(), t = performance.now(), bearer = await r.pair(e, KABIR);
  for (let i = 0; i < 20; i++) expect(await e.bearer(KABIR, W1)).toBe(bearer);
  expect(performance.now() - t).toBeLessThan(1_000);
  expect(existsSync(r.path)).toBe(false);
});

test("a store that was locked at the start is asked again: kept pairings come back, and none was overwritten", async () => {
  const r = rig(), kept = await r.pair(r.start(), KABIR), file = readFileSync(r.path, "utf8");
  r.fail.on = "get";
  const e = r.start();
  expect(await e.bearer(KABIR, W1)).toBeNull();
  const two = r.start(RIYA), riya = await r.pair(two, RIYA);
  expect(readFileSync(r.path, "utf8")).toBe(file);
  r.fail.on = undefined;
  expect(await e.bearer(KABIR, W1)).toBeNull(); // not asked again at once
  r.clock.now += 61_000;
  expect(await e.bearer(KABIR, W1)).toBe(kept);
  // Riya paired while it was locked: that pairing is stored as soon as it opens, beside the pairing already there.
  expect(await two.bearer(KABIR, W1)).toBe(kept);
  await Bun.sleep(10);
  expect([await r.start().bearer(KABIR, W1), await r.start().bearer(RIYA, W1)]).toEqual([kept, riya]);
});

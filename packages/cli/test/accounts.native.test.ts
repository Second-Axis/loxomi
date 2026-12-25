import { expect, test, describe } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Accounts, childEnv, label, tags } from "../src/accounts";
import { gate, planUsage, selection } from "../src/engines";
import { Subscriptions } from "../src/subscriptions";
import { claudeEventQuota, claudeQuota } from "../src/claude";
import { codexQuota } from "../src/codex";
import type { Limits } from "@secondaxis/core";
const temp = () => mkdtempSync(join(tmpdir(), "loxomi-unit-"));
const keys = () => {
  const data = new Map<string, string>();
  return {
    async get({ name }: { name: string }) {
      return data.get(name) ?? null;
    },
    async set({ name, value }: { name: string; value: string }) {
      data.set(name, value);
    },
    async delete({ name }: { name: string }) {
      return data.delete(name);
    },
  };
};
const sample = "sk-ant-oat01-" + "dummy".repeat(10);
describe("private accounts", () => {
  test("authenticated encryption, owner-only permissions, no plaintext in metadata, edits preserve tokens", async () => {
    const store = new Accounts(temp(), keys());
    await store.add({ name: "one", tags: ["coding"], provider: "claude" }, sample);
    expect(await store.token("one")).toBe(sample);
    for (const ext of [".enc", ".json"]) {
      const file = store.file("one", ext);
      expect(statSync(file).mode & 0o777).toBe(0o600);
      expect(readFileSync(file, "utf8")).not.toContain(sample);
    }
    store.retag("one", tags("Code,code,work"));
    expect(store.list()).toEqual([{ name: "one", provider: "claude", tags: ["code", "work"] }]);
    expect(await store.token("one")).toBe(sample);
    await expect(store.add({ name: "one", provider: "claude", tags: [] }, sample)).rejects.toThrow("already");
    const file = store.file("one", ".enc");
    const bytes = Buffer.from(JSON.parse(readFileSync(file, "utf8")), "base64");
    bytes[4] = bytes[4]! ^ 1;
    writeFileSync(file, JSON.stringify(bytes.toString("base64")));
    await expect(store.token("one")).rejects.toThrow();
  });
  test("Codex logins have private separate homes and retaggable local alias", async () => {
    const store = new Accounts(temp(), keys());
    const homes: string[] = [];
    for (const name of ["a", "b"])
      await store.add({ name, provider: "codex", tags: ["work"] }, async (home) => {
        homes.push(home);
        expect(statSync(home).mode & 0o777).toBe(0o700);
      });
    expect(homes[0]).not.toBe(homes[1]);
    store.retag("codex-local", ["lab"]);
    expect(store.localTags).toEqual(["lab"]);
    expect(await new Subscriptions(store, false).accounts()).toHaveLength(2);
  });
  test("labels cannot be paths or tokens, no ambient API credential inheritance", () => {
    for (const name of ["../bob", "a/b", "", ".", "sk-ant-abc", "a\nb"]) expect(() => label(name)).toThrow();
    for (const key of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "CODEX_HOME"])
      expect(childEnv()[key]).toBeUndefined();
  });
  test("provider choice persists, CLI overrides stay local and cooldown persists", () => {
    const store = new Accounts(temp(), keys());
    expect(selection([], store).route.preferred).toBe("claude");
    store.prefer("codex");
    store.setModel("codex", "choice", ["other", "default"]);
    expect(selection(["--prefer", "claude", "--tags", "dev,work"], store).route).toEqual({
      preferred: "claude",
      tags: ["dev", "work"],
    });
    expect(selection([], store).route.preferred).toBe("codex");
    expect(selection(["--codex-model", "pin"], store).codex).toBe("pin");
    expect(store.model("codex")).toBe("choice");
    expect(store.alternatives("codex")).toEqual(["other", "default"]);
    const pool = new Subscriptions(store, false);
    pool.record("a", { used: 100, resetsAt: Date.now() + 10000 });
    expect(new Subscriptions(store, false).limits("a")?.used).toBe(100);
    pool.record("a", { used: 55, resetsAt: 1 });
    expect(pool.limits("a")).toBeUndefined();
  });
  test("how much of the plan is used counts only what a provider reported (task 704)", async () => {
    const store = new Accounts(temp(), keys()), pool = new Subscriptions(store, false), owner = { kind: "user" as const, id: "owner", name: "owner" };
    const used = async (team?: Parameters<typeof planUsage>[2]) => { const [a] = await planUsage(owner, "auto", team, store); return a?.windows && Math.max(...a.windows.map((w) => w.used)); };
    const report = (name: string, info: object) => pool.record(name, claudeEventQuota({ type: "rate_limit_event", rate_limit_info: info } as Parameters<typeof claudeEventQuota>[0])!);
    const later = Math.floor(Date.now() / 1000) + 3600;
    await store.add({ name: "one", tags: [], provider: "claude" }, sample);
    expect(await used()).toBeUndefined();
    // "You may go on" is no figure. Routing reads it as 0.
    report("one", { status: "allowed", rateLimitType: "five_hour", resetsAt: later });
    expect(pool.limits("one")?.used).toBe(0);
    expect(await used()).toBeUndefined();
    report("one", { status: "allowed", rateLimitType: "five_hour", utilization: 0.12, resetsAt: later });
    expect(await used()).toBe(12);
    // The fullest window counts, whichever was reported last.
    report("one", { status: "allowed", rateLimitType: "seven_day", utilization: 0.63, resetsAt: later });
    report("one", { status: "allowed", rateLimitType: "five_hour", utilization: 0.2, resetsAt: later });
    expect(await used()).toBe(63);
    // An account that a teammate shares is never spent on this, however empty it is.
    const lent = { pool: (p: Subscriptions) => ({ accounts: async () => (await p.accounts()).map((a) => ({ ...a, lent: true })), limits: (n: string) => p.limits(n), record() {} }) };
    expect(await planUsage(owner, "auto", lent as unknown as Parameters<typeof planUsage>[2], store)).toEqual([]);
    // Codex reports a figure each time, until its window resets.
    const codex = { provider: "codex" as const, name: "two", tags: [] };
    const resetsAt = Date.now() + 60_000;
    pool.record("two", { used: 30, resetsAt });
    expect(pool.windows(codex)).toEqual([{ used: 30, resetsAt }]);
    pool.record("two", { used: 30, resetsAt: Date.now() - 1 });
    expect(pool.windows(codex)).toEqual([]);
  });
  describe("what LM knows about an account whose usage it can't read (task 1037)", () => {
    const H = 3600_000, owner = { kind: "user" as const, id: "owner", name: "owner" };
    /** The accounts of one computer. Codex's own login on this one stays out of it. */
    const world = async (...names: string[]) => {
      const store = new Accounts(temp(), keys());
      store.ignore("codex-local");
      for (const name of names) await store.add({ name, tags: [], provider: "claude" }, sample);
      const pool = (ago = 0) => new Subscriptions(store, false, () => Date.now() - ago);
      const usage = (team?: Parameters<typeof planUsage>[2], model = "auto") => planUsage(owner, model, team, store);
      return { store, pool, usage,
        /** The same for the first account: its fullest window, or the signs that a limit is near. */
        know: async (team?: Parameters<typeof planUsage>[2]) => {
          const [a] = await usage(team);
          return a && (a.windows ? { used: Math.max(...a.windows.map((w) => w.used)) } : { kind: a.kind, near: a.near });
        },
        /** What Claude Code said `ago` ms ago. `left`: how long after now the window resets. */
        said: (name: string, status: string, o: { kind?: string; left?: number; ago?: number; utilization?: number } = {}) =>
          pool(o.ago).record(name, claudeQuota({ status, rateLimitType: o.kind ?? "five_hour", ...(o.left === undefined ? {} : { resetsAt: (Date.now() + o.left) / 1000 }), ...(o.utilization === undefined ? {} : { utilization: o.utilization }) })) };
    };
    const clear = { kind: "Claude", near: undefined }, warned = { kind: "Claude", near: "warned" as const }, refused = { kind: "Claude", near: "refused" as const };

    test("a setup token: nothing yet, allowed, warned, refused", async () => {
      const { said, know } = await world("one");
      expect(await know()).toEqual(clear);
      said("one", "allowed", { left: H });
      expect(await know()).toEqual(clear);
      said("one", "allowed_warning", { left: H });
      expect(await know()).toEqual(warned);
      // Another window is fine. The warning still stands, although routing reads this account as empty again.
      said("one", "allowed", { kind: "seven_day", left: 90 * H });
      expect(await know()).toEqual(warned);
      said("one", "allowed", { left: 5 * H });
      expect(await know()).toEqual(clear);
      said("one", "rejected", { left: H });
      expect(await know()).toEqual(refused);
    });
    test("a warning ends with its window, or after 5 hours when Claude Code named no reset", async () => {
      const { said, know } = await world("one");
      said("one", "allowed_warning", { left: -1000, ago: 2 * H });
      expect(await know()).toEqual(clear);
      said("one", "allowed_warning", { ago: 4 * H });
      expect(await know()).toEqual(warned);
      said("one", "allowed_warning", { ago: 5 * H + 1000 });
      expect(await know()).toEqual(clear);
    });
    test("a refusal counts for the other accounts of that kind too, and only for them", async () => {
      const { store, said, know, pool } = await world("one", "two");
      said("one", "rejected", { left: H });
      expect(await know()).toEqual(refused);
      said("one", "allowed", { left: 5 * H });
      expect(await know()).toEqual(clear);
      // What the engine records when a turn fails with a limit and Claude Code names no reset: a pause of 5 minutes.
      pool(H).record("one", { used: 100, resetsAt: Date.now() - H + 300_000 });
      expect(pool().limits("one")).toBeUndefined();
      expect(await know()).toEqual(refused);
      pool(5 * H + 1000).record("one", { used: 100, resetsAt: Date.now() - 5 * H });
      expect(await know()).toEqual(clear);
      await store.add({ name: "codex", tags: [], provider: "codex" }, async () => {});
      pool().record("codex", { used: 100, resetsAt: Date.now() + H });
      expect(await know()).toEqual(clear);
    });
    test("every own account that can run the model is there, with each window, how long it is and when it ends (task 1202)", async () => {
      const { store, said, usage, pool } = await world("one", "two");
      await store.add({ name: "codex", tags: [], provider: "codex" }, async () => {});
      said("two", "allowed", { left: H, utilization: 0.8 });
      said("two", "allowed", { kind: "seven_day", left: 90 * H, utilization: 0.3 });
      const at = expect.any(Number);
      expect(await usage()).toEqual([
        { account: "one", label: "one", kind: "Claude", near: undefined },
        { account: "two", label: "two", kind: "Claude", near: undefined, windows: [{ used: 80, resetsAt: at, minutes: 300, at }, { used: 30, resetsAt: at, minutes: 10080, at }] },
        { account: "codex", label: "codex", kind: "Codex", near: undefined },
      ]);
      expect((await usage(undefined, "claude-opus-5-6")).map((a) => a.account)).toEqual(["one", "two"]);
      // One that is used up stays in the list, with the time when it has room again.
      const resetsAt = Date.now() + 2 * H;
      pool().record("codex", { used: 100, resetsAt });
      expect((await usage())[2]).toEqual({ account: "codex", label: "codex", kind: "Codex", near: "refused", windows: [{ used: 100, resetsAt }] });
      // Codex says how long each of its windows is.
      pool().record("codex", codexQuota({ primary: { usedPercent: 12, resetsAt: resetsAt / 1000, windowDurationMins: 300 }, secondary: { usedPercent: 60, resetsAt: resetsAt / 1000, windowDurationMins: 10080 } }));
      expect((await usage())[2]!.windows).toEqual([{ used: 12, resetsAt, minutes: 300, at }, { used: 60, resetsAt, minutes: 10080, at }]);
      expect(codexQuota({ primary: { usedPercent: 12, resetsAt: 100, windowDurationMins: 300 }, secondary: { usedPercent: 60, resetsAt: 400, windowDurationMins: null } })).toEqual({ used: 60, resetsAt: 400_000 });
      // A warning with a figure stays a warning.
      said("one", "allowed_warning", { kind: "seven_day", left: 9 * H, utilization: 0.78 });
      expect((await usage())[0]).toMatchObject({ account: "one", near: "warned", windows: [{ used: 78, minutes: 10080 }] });
      // Claude refused, although the last figure was lower.
      said("two", "rejected", { left: 3 * H });
      expect(Math.max(...(await usage()).find((a) => a.account === "two")!.windows!.map((w) => w.used))).toBe(100);
    });
    test("Codex: a figure from its turns, and none once that window has reset", async () => {
      const { store, know, pool } = await world();
      expect(await know()).toBeUndefined();
      await store.add({ name: "codex", tags: [], provider: "codex" }, async () => {});
      expect(await know()).toEqual({ kind: "Codex", near: undefined });
      pool().record("codex", codexQuota({ primary: { usedPercent: 34, resetsAt: Date.now() / 1000 + 3600 } }));
      expect(await know()).toEqual({ used: 34 });
      pool(6 * H).record("codex", codexQuota({ primary: { usedPercent: 97, resetsAt: Date.now() / 1000 - 3600 } }));
      expect(await know()).toEqual({ kind: "Codex", near: undefined });
    });
    test("a Claude sign-in: the figure LM reads itself, and none on an SSH machine that only gets its tokens", async () => {
      const { store, know, said } = await world(), id = "signin-" + "a".repeat(16), at = Date.now();
      const put = (dir: string, name: string, value: object) => { mkdirSync(join(store.root, dir), { recursive: true }); writeFileSync(join(store.root, dir, name), JSON.stringify(value)); };
      put("claude-access", id + ".json", { version: 1, account: id, label: "Work", state: "ok", accessToken: "fake", expiresAt: at + 8 * H, deliveredAt: at });
      expect(await know()).toEqual(clear);
      said(id, "allowed_warning", { left: H });
      expect(await know()).toEqual(warned);
      const mac = await world(), signin = await mac.store.signins.store!.add({ label: "Work", grant: { accessToken: "fake", refreshToken: "fake", expiresAt: at + 8 * H, scopes: ["user:inference", "user:profile"] } as never });
      expect(await mac.know()).toEqual(clear);
      writeFileSync(join(mac.store.root, "claude-signins", signin.id + ".usage.json"), JSON.stringify({ version: 1, id: signin.id, polledAt: at, checkedAt: new Date(at).toISOString(), lastCheck: { at: "", ok: true },
        windows: [{ name: "plan", kind: "five_hour", usedPercent: 12, windowMinutes: 300, resetsAt: at + H }, { name: "plan", kind: "seven_day", usedPercent: 31, windowMinutes: 10080, resetsAt: at + 90 * H }] }));
      expect(await mac.usage()).toEqual([{ account: signin.id, label: "Work", kind: "Claude", near: undefined,
        windows: [{ used: 12, resetsAt: at + H, minutes: 300, at, live: true }, { used: 31, resetsAt: at + 90 * H, minutes: 10080, at, live: true }] }]);
    });
    test("an account the owner connected to one Factory, and one that a teammate shares", async () => {
      const { know } = await world(), records: Record<string, Limits> = {};
      const team = (more: object) => ({ pool: () => ({ accounts: async () => [{ provider: "codex", name: "sub-1", tags: [], ...more }], limits: (n: string) => records[n], record() {} }) }) as unknown as Parameters<typeof planUsage>[2];
      expect(await know(team({}))).toEqual({ kind: "Codex", near: undefined });
      records["sub-1"] = { used: 92, resetsAt: Date.now() + H };
      expect(await know(team({}))).toEqual({ used: 92 });
      expect(await know(team({ provider: "claude" }))).toEqual(warned);
      expect(await know(team({ lent: true }))).toBeUndefined();
    });
  });
  test("limiting window controls reset, rejected and warning are distinct", () => {
    expect(
      codexQuota({ primary: { usedPercent: 45, resetsAt: 100 }, secondary: { usedPercent: 100, resetsAt: 400 } }),
    ).toEqual({ used: 100, resetsAt: 400000 });
    // "exact" marks a provider-reported number; a guessed 90 or an absent utilization is not.
    expect(claudeQuota({ status: "allowed_warning" })).toEqual({ used: 90, exact: false, status: "allowed_warning" });
    // A rejection routes as 100 (limited), but without a reported utilization it is not an exact 100 (#1294).
    expect(claudeQuota({ status: "rejected", resetsAt: 55 })).toEqual({ used: 100, resetsAt: 55000, exact: false, limited: true, status: "rejected" });
    expect(claudeQuota({ status: "rejected", utilization: 1, resetsAt: 55 })).toEqual({ used: 100, resetsAt: 55000, exact: true, limited: true, utilization: 100, status: "rejected" });
    // A partial measurement on a rejection: routing still 100, the measurement kept apart (#1368).
    expect(claudeQuota({ status: "rejected", utilization: 0.42, resetsAt: 55 })).toEqual({ used: 100, resetsAt: 55000, exact: true, limited: true, utilization: 42, status: "rejected" });
    expect(claudeQuota({ status: "allowed", utilization: 0 })).toEqual({ used: 0, exact: true, utilization: 0, status: "allowed" });
    expect(claudeQuota({ status: "allowed" })).toEqual({ used: 0, exact: false, status: "allowed" });
    // The provider's status is kept only when it is a documented value: anything else carries none (#1828).
    for (const status of ["", "Allowed", "warning", "limited", "unknown"])
      expect({ status, q: claudeQuota({ status, utilization: 0.5 }) }).toEqual({ status, q: { used: 50, exact: true, utilization: 50 } });
    expect(claudeQuota({} as Parameters<typeof claudeQuota>[0])).toEqual({ used: 0, exact: false });
  });
  test("only a finite number is a Claude measurement: 0 counts, null, NaN and strings read as absent (#1577)", () => {
    for (const status of ["allowed", "allowed_warning", "rejected"])
      expect({ status, q: claudeQuota({ status, utilization: 0, resetsAt: 55 }) })
        .toMatchObject({ status, q: { exact: true, utilization: 0, used: status === "rejected" ? 100 : 0 } });
    // The routing value of an absent utilization, as today: 0 allowed, 90 allowed_warning, 100 rejected.
    const absent = { allowed: { used: 0, exact: false }, allowed_warning: { used: 90, exact: false }, rejected: { used: 100, exact: false, limited: true as const } };
    for (const [status, expected] of Object.entries(absent))
      for (const utilization of [undefined, null, NaN, Infinity, "0.5", "", {}]) {
        const data = { status, ...(utilization === undefined ? {} : { utilization }), resetsAt: 55 } as Parameters<typeof claudeQuota>[0];
        expect({ status, utilization: String(utilization), q: claudeQuota(data) })
          .toEqual({ status, utilization: String(utilization), q: { ...expected, resetsAt: 55000, status: status as NonNullable<Limits["status"]> } });
      }
    // Through the transport's own JSON parse: "utilization": null stays absent.
    expect(claudeEventQuota(JSON.parse('{"type":"rate_limit_event","rate_limit_info":{"status":"allowed","rateLimitType":"five_hour","utilization":null}}')))
      .toEqual({ used: 0, exact: false, kind: "five_hour", status: "allowed" });
  });
  test("risky commands and protected paths have a floor independent of project settings", () => {
    expect(gate("bash", { command: "git status && git push" })).toBe("ask");
    expect(gate("bash", { command: "git push --force origin main" })).toBe("deny");
    expect(gate("write", { path: "folder/.env.local" })).toBe("deny");
    expect(gate("edit", { path: "src/a.ts" })).toBe("allow");
  });
});

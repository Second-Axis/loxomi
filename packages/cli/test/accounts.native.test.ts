import { expect, test, describe } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Accounts, childEnv, label, tags } from "../src/accounts";
import { gate, selection } from "../src/engines";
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

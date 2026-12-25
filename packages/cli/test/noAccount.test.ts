// Task 1494: a reset time that nobody said is never shown as one, and why no account ran a turn reaches only the person whose accounts they are.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LedgerEvent } from "@secondaxis/core";
import { Accounts } from "../src/accounts";
import { Subscriptions } from "../src/subscriptions";
import { TeamStore } from "../src/teamCredentials";

const dirs: string[] = [];
const dir = () => { const d = mkdtempSync(join(tmpdir(), "lm-no-account-")); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

test("a refusal without a time is a guess until the provider names one", () => {
  let now = 1_800_000_000_000;
  const pool = new Subscriptions(new Accounts(dir()), false, () => now), hour = 3_600_000;
  // Codex: only the figures of the full window carry a time.
  pool.record("codex-local", { used: 100, resetsAt: now + 300_000, guess: true });
  expect(pool.limits("codex-local")).toMatchObject({ used: 100, resetsAt: now + 300_000, guess: true });
  pool.record("codex-local", { used: 100, resetsAt: now + hour });
  expect(pool.limits("codex-local")).toMatchObject({ used: 100, resetsAt: now + hour });
  expect(pool.limits("codex-local")).not.toHaveProperty("guess");
  // Claude: the window that refused names its time, whatever the engine recorded after it.
  pool.record("claude-a", { used: 100, limited: true, exact: false, kind: "five_hour", status: "rejected", resetsAt: now + 2 * hour });
  pool.record("claude-a", { used: 100, resetsAt: now + 300_000, guess: true });
  expect(pool.limits("claude-a")).toMatchObject({ used: 100, resetsAt: now + 2 * hour });
  expect(pool.limits("claude-a")).not.toHaveProperty("guess");
  // One that refused without a time.
  pool.record("claude-b", { used: 100, limited: true, exact: false, kind: "five_hour", status: "rejected" });
  expect(pool.limits("claude-b")).toMatchObject({ used: 100, guess: true });
  now += 300_001;
  expect(pool.limits("claude-b")).toBeUndefined();
});

test("only the person whose accounts they are reads why", () => {
  const owner = { kind: "user", id: "aakash" } as const, team = new TeamStore(dir(), "f", owner, {});
  const event = (whose: string): LedgerEvent => ({ id: "1", sessionId: "s", parentId: null, ts: new Date().toISOString(), kind: "turn.completed", author: { kind: "agent", id: "main" },
    payload: { stopReason: "error", code: "no_account", error: "Your Codex plan is used up until 2:05 PM.", noAccount: { whose, connect: "another", until: 5, times: [{ text: "2:05 PM", at: 5 }] }, requestedBy: { kind: "user", id: whose } } } as unknown as LedgerEvent);
  const { eventFor } = team.hooks(), read = (who: string, whose: string) => eventFor("user:" + who, event(whose)).payload as Record<string, unknown>;
  expect(read("aakash", "aakash")).toEqual(event("aakash").payload as Record<string, unknown>);
  expect(read("kabir", "kabir")).toEqual(event("kabir").payload as Record<string, unknown>);
  for (const [who, whose, name] of [["kabir", "aakash", "Aakash"], ["aakash", "kabir", "Kabir"], ["riya", "kabir", "Kabir"]] as const) {
    expect(read(who, whose)).toEqual({ stopReason: "error", code: "no_account", error: `This didn't run. Only ${name} can see why.`, requestedBy: { kind: "user", id: whose } });
    expect(JSON.stringify(eventFor("user:" + who, event(whose)))).not.toMatch(/Codex|2:05|until/);
  }
  // Other failures stay as they are.
  const other = { ...event("aakash"), payload: { stopReason: "error", error: "Codex ended early." } } as LedgerEvent;
  expect(eventFor("user:kabir", other)).toEqual(other);
  team.close();
});

// Task 1494: what a person reads when no account could run their message.
import { expect, test } from "bun:test";
import { noAccount, timeText, type Account, type Limits, type NoAccount } from "../src";

const now = new Date(2026, 11, 25, 9, 0).getTime(), at = (h: number, m = 0, day = 25) => new Date(2026, 11, day, h, m).getTime();
const codex: Account = { name: "codex-local", provider: "codex", tags: [] }, claude: Account = { name: "signin-1", provider: "claude", tags: [] };
const more: Account = { name: "claude-b", provider: "claude", tags: [] }, lent: Account = { name: "sub-9", provider: "codex", tags: [], lent: true };
const say = (accounts: Account[], limits: Record<string, Limits> = {}, o: Partial<Parameters<typeof noAccount>[0]> = {}) =>
  noAccount({ whose: "u", offered: accounts, fitting: accounts, limits: (n) => limits[n], now, ...o });

test("which plan, until when, and what to do", () => {
  const e = say([codex], { "codex-local": { used: 100, resetsAt: at(14, 5) } });
  expect(e.message).toBe("Your Codex plan is used up until 2:05 PM. Send your message again then, or connect another account in Settings › Accounts.");
  expect(e.detail).toEqual({ whose: "u", connect: "another", until: at(14, 5), times: [{ text: "2:05 PM", at: at(14, 5) }],
    why: "Your Codex plan is used up until 2:05 PM." });
  // Another day is named, never "tomorrow": the message stays in the chat.
  expect(say([codex], { "codex-local": { used: 100, resetsAt: at(13, 54, 26) } }).message).toStartWith("Your Codex plan is used up until Sat, Dec 26 at 1:54 PM.");
  expect(timeText(at(0, 0), now)).toBe("12:00 AM");
});

test("several plans, and a time that nobody said", () => {
  const until = (t: number): Limits => ({ used: 100, resetsAt: t }), unknown: Limits = { used: 100, resetsAt: now + 300_000, guess: true };
  expect(say([codex, claude], { "codex-local": until(at(18)), "signin-1": until(at(11)) }).message).toStartWith("Your Claude and Codex plans are used up, one of them until 11:00 AM.");
  expect(say([claude, more], { "signin-1": unknown, "claude-b": until(at(11)) }).message).toStartWith("Your 2 Claude plans are used up, one of them until 11:00 AM.");
  const none = say([claude], { "signin-1": unknown });
  expect(none.message).toBe("Your Claude plan is used up. Claude didn't say when it has room again. Send your message again later, or connect another account in Settings › Accounts.");
  expect(none.detail).toEqual({ whose: "u", connect: "another", why: "Your Claude plan is used up. Claude didn't say when it has room again." });
});

test("no account, a sign-in that ended, and one that doesn't fit", () => {
  expect(say([])).toMatchObject({ detail: { connect: "first" },
    message: "No Claude or Codex account is connected yet, and agents need one to work. Connect one in Settings › Accounts, then send your message again." });
  expect(say([codex], {}, { tried: new Map([["codex-local", "auth"]]) }).message).toBe("Your Codex sign-in no longer works. Sign in again in Settings › Accounts, then send your message again.");
  expect(say([codex], {}, { fitting: [] }).message).toStartWith("None of your accounts fits, because LM was started for certain accounts only.");
  expect(say([codex], { "codex-local": { used: 100, resetsAt: at(14) } }, { signin: "Claude sign-in \"Work\" needs you." }).message)
    .toBe("Your Codex plan is used up until 2:00 PM. Claude sign-in \"Work\" needs you. Send your message again then, or connect another account in Settings › Accounts.");
});

test("an account that somebody shares is never described", () => {
  const e = say([codex, lent], { "codex-local": { used: 100, resetsAt: at(14) }, "sub-9": { used: 100, resetsAt: at(10) } });
  expect(e.message).toBe("Your Codex plan is used up until 2:00 PM. No account that others share with you could run this either. Send your message again then, or connect another account in Settings › Accounts.");
  expect(e.detail.until).toBe(at(14));
  const only = say([lent], { "sub-9": { used: 100, resetsAt: at(10) } });
  expect(only.message).toBe("No account that others share with you could run this now. Connect one of your own in Settings › Accounts, then send your message again.");
  expect(only.detail).toEqual({ whose: "u", connect: "first", why: "No account that others share with you could run this now.", todo: "Connect one of your own in Settings › Accounts" });
});

test("what waits says so, and when it goes on", () => {
  const e = say([codex], { "codex-local": { used: 100, resetsAt: at(14, 5) } }), sooner = " To go on sooner, connect another account in Settings › Accounts.";
  const waits = (x: NoAccount, on: "message" | "work" = "message", since = now) => { const w = x.waiting(on, since); expect(w.detail).toEqual({ ...x.detail, waits: true }); return w.message; };
  expect(waits(e)).toBe("Your Codex plan is used up until 2:05 PM. Your message waits and is answered then." + sooner);
  expect(waits(e, "work")).toBe("Your Codex plan is used up until 2:05 PM. The work goes on by itself then." + sooner);
  const unknown = say([claude], { "signin-1": { used: 100, resetsAt: now + 300_000, guess: true } });
  expect(waits(unknown)).toBe("Your Claude plan is used up. Claude didn't say when it has room again. Your message waits, and LM looks again every few minutes." + sooner);
  expect(waits(unknown, "work")).toEndWith("The work waits, and LM looks again every few minutes." + sooner);
  // Over a day later nobody may want the answer any more. A job goes on however long it took.
  const late = say([codex], { "codex-local": { used: 100, resetsAt: at(14, 5, 28) } });
  expect(waits(late)).toBe("Your Codex plan is used up until Mon, Dec 28 at 2:05 PM. Your message waits. That is more than a day, so LM asks you then before it sends it." + sooner);
  expect(waits(late, "work")).toContain("The work goes on by itself then.");
  expect(waits(e, "message", at(14, 0, 24))).toContain("LM asks you then");
  expect(waits(say([]), "work")).toBe("No Claude or Codex account is connected yet, and agents need one to work. Connect one in Settings › Accounts. The work goes on by itself then.");
});

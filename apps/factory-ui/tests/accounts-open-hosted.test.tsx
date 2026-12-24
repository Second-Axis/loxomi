// #1867: hosted Settings (packages/remote/hosted swaps lib/client for a relay transport that exports hosted = true)
// keeps today's team reads: plain, no `open` or `passive` field and no separate open. The relay's settings route refuses
// fields it doesn't know ("Unexpected field."), so the open/passive split is local-only. The real Settings runs
// through the hook host (no DOM) with lib/client's hosted flag set; fetch is a fake that counts each team read.
// Synthetic data only.
import assert from "node:assert/strict";
import { mock } from "bun:test";
import { createElement } from "react";

const real = await import("../lib/client");
mock.module("../lib/client", () => ({ ...real, hosted: true }));
const { default: Settings, hosted } = await import("../app/settings");
const { team } = await import("../lib/settings");
const { mount } = await import("./hook-host");

assert.equal(hosted, true, "Settings sees the hosted transport");
const reads: Record<string, unknown>[] = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (_url: string, init: RequestInit) => {
  const p = JSON.parse(String(init.body)) as Record<string, unknown>;
  const reply = (v: unknown) => new Response(JSON.stringify(v), { status: 200 });
  if (p.op === "factories") return reply({ status: "ok", factories: [{ id: "alpha-factory", role: "user" }] });
  if (p.op === "team") {
    reads.push(p);
    return reply(team({ factory: "alpha-factory", viewer: { principal: "user:mira", role: "user" }, accounts: [{ id: "sub_mira1", provider: "codex",
      label: "mira-plus", holder: "user:mira", mine: true, source: "device-login", state: "connected", pool: { eligible: true },
      canDisconnect: true, canRefresh: true, live: true, windows: null, checkedAt: null }], canAdd: {} }));
  }
  return reply({ error: "Unexpected request." });
}) as typeof fetch;
try {
  const page = mount(createElement(Settings, { project: "synthetic-project", workspace: "Synthetic" }), ["Settings", "FactorySettings", "Accounts"]);
  await page.settle(60);
  assert.ok(reads.length >= 1, "Settings loaded");
  assert.deepEqual(reads.map(r => Object.keys(r).sort()), reads.map(() => ["factory", "op", "project"]), "no open or passive field, ever");
  assert.equal(reads.length, 1, "one read at mount: the poll itself, no separate open");
  page.unmount();
  console.log("PASS hosted Settings keeps plain team reads: no open or passive field and no separate open (the relay refuses unknown fields)");

  // #2442: hosted Accounts never lists usage sign-in rows, even if a row reached the page (the host sends none remotely;
  // this is the page's own guard). Task 33: the owner with the capability can sign in, since the sign-in works from any
  // browser through Claude's code page; a member never can. Task 38: that is Sign in with Claude, in the Claude Code card.
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { UIProvider } = await import("../app/ui");
  const { default: Accounts, moreItems } = await import("../app/accounts");
  const ownerView = team({ factory: "alpha-factory", viewer: { principal: "user:owner", role: "owner" }, canAdd: { usageSignin: { method: "signin" } },
    accounts: [{ id: "us_00000000000000c1", provider: "claude", label: "Hosted Usage", holder: "user:owner", mine: true, source: "usage-signin",
      kind: "usage_signin", account: null, state: "connected", pool: { eligible: false, reason: "usage_only" }, canDisconnect: false,
      canRefresh: true, live: true, windows: [{ name: "plan", kind: "five_hour", usedPercent: 10, windowMinutes: 300, resetsAt: null }], checkedAt: null }] });
  assert.equal(ownerView.usageSignins?.length, 1, "the row decoded, so the page's guard is what hides it");
  const html = renderToStaticMarkup(createElement(UIProvider, null, createElement(Accounts, { view: ownerView, factory: "alpha-factory", pending: null,
    mutate: async () => undefined, refresh: () => {}, project: "synthetic-project", opened: null })));
  assert.ok(html.length > 0);
  assert.doesNotMatch(html, /Hosted Usage|us_00000000000000c1/, "no row");
  assert.doesNotMatch(html, /accounts-usage-signins|Add usage sign-in/, "no usage card without rows, and no second flow");
  assert.match(html, /Sign in with Claude<\/button>/);
  const memberView = team({ factory: "alpha-factory", viewer: { principal: "user:mira", role: "user" }, canAdd: { usageSignin: { method: "signin" } }, accounts: [] });
  const theirs = renderToStaticMarkup(createElement(UIProvider, null, createElement(Accounts, { view: memberView, factory: "alpha-factory", pending: null,
    mutate: async () => undefined, refresh: () => {}, project: "synthetic-project", opened: null })));
  assert.doesNotMatch(theirs, /accounts-usage-signins|Add usage sign-in|Sign in with Claude/, "never a member");
  // Task 343: deleting stays on the Mac. Hosted Accounts never offers it, even if a row said it could.
  const hostedRow = team({ factory: "alpha-factory", viewer: { principal: "user:owner", role: "owner" }, accounts: [{ id: "acc_00000000000000a1", provider: "claude",
    label: "work", holder: "user:owner", mine: true, source: "setup-token", state: "connected", pool: { eligible: true }, canDelete: true, lastRunnable: true }] }).accounts![0]!;
  assert.equal(hostedRow.canDelete, true, "the row decoded, so the page's guard is what hides it");
  assert.deepEqual(moreItems(hostedRow, false), ["Details"], "no Delete when hosted");
  // Task 370: the owner's relayed read lists the Sign in with Claude accounts, without their email. Hosted Accounts shows
  // the row with the host's usage and offers only what the relay takes: Details, and Sign in again (usage-signin-start).
  const held = { id: "signin-0123456789abcdef", provider: "claude", label: "Studio Max", holder: "user:owner", mine: true, source: "claude-signin",
    account: null, state: "connected", pool: { eligible: true }, canDisconnect: false, canRefresh: false, live: true, usage: "reported",
    windows: [{ name: "plan", kind: "five_hour", usedPercent: 23, windowMinutes: 300, resetsAt: null }], checkedAt: Date.now() - 60_000,
    lastCheck: { at: Date.now() - 60_000, ok: true } };
  const page370 = (row: object) => renderToStaticMarkup(createElement(UIProvider, null, createElement(Accounts, { view: team({ factory: "alpha-factory",
    viewer: { principal: "user:owner", role: "owner" }, canAdd: { usageSignin: { method: "signin" } }, accounts: [row] }), factory: "alpha-factory",
    pending: null, mutate: async () => undefined, refresh: () => {}, project: "synthetic-project", opened: null })));
  const listed = page370(held);
  assert.match(listed, /data-claude-signin=""/);
  assert.match(listed, /Studio Max/);
  assert.match(listed, /77% left/);
  assert.doesNotMatch(listed, /data-signed-in|@example\.com/, "no email line");
  assert.doesNotMatch(listed, /Check usage for|Check now|Retry/, "no usage check the relay would refuse");
  const row370 = team({ factory: "alpha-factory", viewer: { principal: "user:owner", role: "owner" }, accounts: [{ ...held, canDelete: true }] }).accounts![0]!;
  assert.deepEqual(moreItems(row370, false, true), ["Details", "Sign in again…"], "no Delete when hosted");
  const ended = page370({ ...held, state: "unavailable", reason: "sign_in_again", pool: { eligible: false, reason: "sign_in_again" } });
  assert.match(ended, /Login ended/);
  assert.match(ended, /Sign in again<span/);
  const { relayedSigninOps } = await import("../lib/bridge");
  assert.ok(relayedSigninOps.has("usage-signin-start"), "Sign in again is an op the relay takes");
  // Task 453: a teammate's own Claude account, on the hosted page: theirs to sign in again, turn off and delete. The
  // relay takes each of those ops from a member.
  const mira = { principal: "user:mira", role: "user" };
  const own = { ...held, id: "ms_0123456789abcdef", holder: "user:mira", canDisconnect: true };
  const theirView = (row: object) => team({ factory: "alpha-factory", viewer: mira, canAdd: { claudeSignin: { method: "signin" } }, accounts: [row] });
  assert.deepEqual(moreItems(theirView(own).accounts![0]!, false, true), ["Details", "Sign in again…", "Turn off", "Delete…"]);
  assert.deepEqual(moreItems(theirView({ ...own, mine: false, canDisconnect: false }).accounts![0]!, false), ["Details"], "another teammate's");
  const mine = renderToStaticMarkup(createElement(UIProvider, null, createElement(Accounts, { view: theirView(own), factory: "alpha-factory",
    pending: null, mutate: async () => undefined, refresh: () => {}, project: "synthetic-project", opened: null })));
  assert.match(mine, /Sign in with Claude<\/button>/);
  assert.match(mine, /77% left/);
  console.log("PASS hosted Accounts: a teammate signs in with their own Claude, turns it off and deletes it (task 453)");
  console.log("PASS hosted Accounts lists Sign in with Claude accounts with usage, without an email, Refresh or Delete (task 370)");
  console.log("PASS hosted Accounts: no usage sign-in row ever; the owner with the capability gets Sign in with Claude (tasks 33, 38); a member never");
} finally {
  globalThis.fetch = realFetch;
}

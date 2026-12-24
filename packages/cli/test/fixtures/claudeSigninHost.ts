// One LM host on "this Mac", as a separate process, for the Claude sign-in
// fixtures (task 38). It is built from the production pieces a host uses for a
// Claude turn: Accounts (and its sign-in store under the shared root), the
// Subscriptions pool, the background refresher, and the Claude adapter, which
// starts the fake `claude` with the credential claudeCredential() chose. No
// real credential or endpoint is involved: the OAuth client is the fake one.
//   bun claudeSigninHost.ts <config json>
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Attempt } from "@secondaxis/core";
import { Accounts } from "../../src/accounts";
import { Claude } from "../../src/claude";
import { endRefreshes, startRefresher } from "../../src/claudeSignin/store";
import { Subscriptions } from "../../src/subscriptions";
import { fileKeys } from "../fakeClaudeOAuth";

const c = JSON.parse(process.argv[2]!) as {
  root: string; keys: string; oauth: import("../../src/claudeSignin/contract").ClaudeOAuthClient; bin: string;
  durationMs: number; gapMs: number; refresherMs: number; out: string; account?: string;
  /** A file with the time sign-ins and durationMs run on, which the test moves. Without it, the real clock. */
  clock?: string;
};
const now = () => c.clock ? Number(readFileSync(c.clock, "utf8")) : Date.now();
const store = new Accounts(c.root, fileKeys(c.keys), { oauth: c.oauth, now });
const pool = new Subscriptions(store, false);
const stop = startRefresher(store.signins.store!, c.refresherMs);
const claude = new Claude(store, c.bin);
const cwd = mkdtempSync(join(tmpdir(), "lm-signin-host-"));
const results: { outcome: string; at: number; account: string | null }[] = [];
const deadline = now() + c.durationMs;
while (now() < deadline) {
  const started = now();
  const accounts = (await pool.accounts()).filter((a) => a.provider === "claude" && (!c.account || a.name === c.account));
  const account = accounts[0];
  if (!account) {
    results.push({ outcome: "no_account", at: Date.now(), account: null });
  } else {
    const turn: Attempt = {
      account, cwd, prompt: "test", instructions: "test", tools: [], signal: AbortSignal.timeout(c.clock ? 120_000 : 20_000),
      async call() { return "ok"; }, text() {}, usage() {}, quota() {},
    };
    const r = await claude.run(turn).catch((e) => ({ outcome: "error:" + (e as Error).message }));
    results.push({ outcome: r.outcome, at: Date.now(), account: account.name });
  }
  process.send?.({ started }); // the clock when this finished turn began
  await Bun.sleep(c.gapMs);
}
stop();
await endRefreshes(); // as the host does before it exits
writeFileSync(c.out, JSON.stringify(results));
process.exit(0);

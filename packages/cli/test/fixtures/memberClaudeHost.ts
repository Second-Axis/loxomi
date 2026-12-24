// One LM host as a separate process, for a teammate's own Claude sign-in (task 453): the team store, its pool, the
// background refresher over teammates' sign-ins and the Claude adapter, with the fake OAuth client and a fake `claude`.
// It runs the teammate's turns until the shared clock has moved durationMs, and notes what the owner's turns could use.
//   bun memberClaudeHost.ts <config json>
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Attempt, Pool, UserPrincipal } from "@secondaxis/core";
import { Accounts } from "../../src/accounts";
import { Claude } from "../../src/claude";
import { endRefreshes, startRefresher } from "../../src/claudeSignin/store";
import { TeamStore } from "../../src/teamCredentials";
import { fileKeys, memoryKeys } from "../fakeClaudeOAuth";

const c = JSON.parse(process.argv[2]!) as { dir: string; lm: string; keys: string; clock: string; factory: string;
  oauth: import("../../src/claudeSignin/contract").ClaudeOAuthClient; bin: string; durationMs: number; out: string };
const now = () => Number(readFileSync(c.clock, "utf8"));
const kabir: UserPrincipal = { kind: "user", id: "kabir" };
const team = new TeamStore(c.dir, c.factory, { kind: "user", id: "aakash" }, { keys: fileKeys(c.keys), now, memberClaude: { oauth: c.oauth, now } });
const stop = startRefresher(team.memberClaude!, 50);
const none: Pool = { async accounts() { return []; }, limits() { return undefined; }, record() {} };
const capacity = team.capacity(), pool = capacity.pool(none);
const claude = new Claude(new Accounts(c.lm, memoryKeys()), c.bin, undefined, capacity.credentials);
const cwd = mkdtempSync(join(tmpdir(), "lm-member-host-"));
const results: { outcome: string; account: string | null; owner: string[] }[] = [];
for (const deadline = now() + c.durationMs; now() < deadline; await Bun.sleep(40)) {
  const started = now(), account = (await pool.accounts(kabir))[0];
  const outcome = account ? (await claude.run({ account, cwd, prompt: "test", instructions: "test", tools: [], initiator: kabir,
    signal: AbortSignal.timeout(60_000), async call() { return "ok"; }, text() {}, usage() {}, quota() {} } as Attempt)
    .catch((e) => ({ outcome: "error:" + (e as Error).message }))).outcome : "no_account";
  results.push({ outcome, account: account?.name ?? null, owner: (await pool.accounts()).map((a) => a.name) });
  process.send?.({ started }); // the clock when this finished turn began
}
stop();
await endRefreshes(); // as the host does before it exits
writeFileSync(c.out, JSON.stringify(results));
process.exit(0);

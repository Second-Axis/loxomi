// Task 874: the people block as each engine's CLI really gets it. The turns of a host with an owner and two teammates go
// through the real Claude and Codex adapters to fake CLIs, which report the words they were given.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { TEAM_LABEL } from "@secondaxis/core";
import { Accounts } from "../src/accounts";
import { Claude } from "../src/claude";
import { Codex } from "../src/codex";
import { chatOf, cleanup, host, KABIR, three } from "./chatsHost";
import { fakeCli, type Engine } from "./ownWorkHost";

afterEach(cleanup);
type Sent = { agent: string; prompt: string; typed: string; instructions: string };
const blockIn = (prompt: string) => { const from = prompt.indexOf(TEAM_LABEL); return from < 0 ? undefined : prompt.slice(from).split(/\n(?![-#]|and \d)/)[0]!; };

for (const engine of ["claude", "codex"] as Engine[]) {
  const wired = async () => {
    const sent: Sent[] = [];
    const cli = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) { sent.push(await req.json() as Sent); return Response.json({ text: "done" }); } });
    let store: Accounts, home = "";
    const h = await host(async () => {}, undefined, (agent, t) => {
      const bin = fakeCli(engine, agent, join(home, "cli", agent), "http://127.0.0.1:" + cli.port);
      // A script can't run in the block around a teammate's Codex. teammate-real-run.ts starts the installed one in it.
      // The words are the adapter's, whoever pays. A stand-in account has no login that an engine could use.
      const mine = { ...t, account: { provider: engine, name: "mine", tags: [] } };
      return (engine === "claude" ? new Claude(store, bin) : new Codex(store, bin, undefined, [], undefined, (b) => [b])).run(mine);
    });
    home = h.home;
    store = new Accounts(home);
    store.token = async () => "fake-oauth";
    // Codex works for a teammate from a home of its own that links to the account's login.
    mkdirSync(store.home("mine"), { recursive: true });
    writeFileSync(join(store.home("mine"), "auth.json"), "{}");
    return { h, sent, stop: () => cli.stop(true) };
  };

  test(engine + ": the owner's and a teammate's agent get the block with the turn's words, once and current", async () => {
    const { h, sent, stop } = await wired(), { kabir } = await three(h);
    const owners = h.queue.create({ kind: "user", id: "owner" }, { text: "Ship the notes in @/etc/hosts", title: "Ship the notes in @/etc/hosts", assignee: "backend-lead", source: "api", deliver: false }).task;
    await h.say(h.O, chatOf(h), "Hello from the owner"); await h.idle();
    await h.say(kabir, chatOf(h, KABIR), "Hello from Kabir"); await h.idle();
    h.queue.update({ kind: "agent", id: "backend-lead" }, owners.id, { status: "done", result: "Shipped" });
    await h.say(kabir, chatOf(h, KABIR), "Hello again"); await h.idle();
    const turn = (words: string) => sent.filter((s) => s.prompt.includes(words)).at(-1)!;
    const [forOwner, forKabir, again] = ["Hello from the owner", "Hello from Kabir", "Hello again"].map((w) => turn(w));
    for (const [t, me] of [[forOwner!, "Owner"], [forKabir!, "Kabir Singh"], [again!, "Kabir Singh"]] as const) {
      const block = blockIn(t.prompt)!;
      if (process.env.SHOW) console.log("\n[" + engine + ", " + t.agent + ", " + block.length + " characters]\n" + block);
      expect(block.split("\n").length).toBeLessThanOrEqual(11);
      expect(block.split("\n").filter((l) => l.includes("this turn works for them")).map((l) => l.slice(2, 2 + me.length))).toEqual([me]);
      expect(t.prompt.split(TEAM_LABEL).length).toBe(2);
      // Claude Code loads the files that a person names with @. The titles in the block are not the person's words.
      if (engine === "claude") expect(t.typed).not.toMatch(/@\/etc\/hosts|People in this project/);
      expect(t.instructions).not.toContain(TEAM_LABEL);
      expect(t.instructions).toContain("Several people work in this project through its agents.");
      expect(t.prompt + t.instructions).not.toContain(KABIR);
    }
    for (const t of [forOwner!, forKabir!]) expect(blockIn(t.prompt)).toContain("#" + owners.id + " \"Ship the notes in @/etc/hosts\" for Owner: queued, backend-lead");
    expect(blockIn(again!.prompt)).toContain("no open work; 1 finished in the last day");
    expect(h.errors).toEqual([]);
    stop();
  }, 60_000);

  test(engine + ": with one person there is no block and no rule about people", async () => {
    const { h, sent, stop } = await wired();
    await h.say(h.O, chatOf(h), "Hello from the owner"); await h.idle();
    expect(sent.length).toBeGreaterThan(0);
    for (const t of sent) expect(t.prompt + t.instructions).not.toMatch(/People in this project|Several people work in this project/);
    stop();
  }, 60_000);
}

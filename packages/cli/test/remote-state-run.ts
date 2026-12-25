// Tasks 1217 and 1361: one host on a Mac runs the remote connector, and every project shows its state. Three real LM hosts
// in one throwaway HOME, with a relay that LM builds and runs on this Mac.
//
//   bun packages/cli/test/remote-state-run.ts [--code=<checkout>] [--before=<checkout>] [--order=abc]
//
// The hosts start in each of the six orders, all at once, each order in a HOME of its own. In each order a host without
// the connector stops and comes back, the one with the connector is stopped, and the next one is killed. Later the holder
// is killed while two hosts wait, and at the end the lock names another program, as after a restart of the Mac. Then what
// a person sees in each project is compared with the host that has the connector: Settings, `lm remote` and the address
// for agents elsewhere. --code is the LM under test and defaults to this checkout. --before names an older LM: its three hosts
// are replaced one after the other, as an update does it. Stand-ins as in realHosts.ts, and no login. Nothing outside this
// Mac is reached.
import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { workspaceId } from "../src/agentStore";
import { connectorStatusPath, readConnectorStatus, startLocalRelay } from "../../remote/src/connectorConfig";
import { alive, checks, freePort, HERE, option, realHosts, until } from "./realHosts";

// One order of a run that started all six: it ends with that run.
if (process.argv.includes("--part")) void (async () => { for await (const _ of Bun.stdin.stream()) { /* Its end is the end of that run. */ } process.exit(1); })();
const code = resolve(option("code") ?? HERE), before = option("before"), order = option("order"), { check, finish } = checks();
if (!before && !order) {
  await Promise.all(["abc", "acb", "bac", "bca", "cab", "cba"].map(async (one) => {
    const p = Bun.spawn([process.execPath, import.meta.path, ...process.argv.slice(2), "--order=" + one, "--part"], { stdin: "pipe", stdout: "pipe", stderr: "inherit" });
    const said = await new Response(p.stdout).text();
    console.log("order " + one + "\n" + said.trim());
    check("order " + one, await p.exited === 0);
  }));
  finish();
}
const h = await realHosts("agents", ["a", "b", "c"], () => `for await (const _ of console); process.exit(0);`);
const remote = join(h.root, "remote"), PUBLIC = "https://lm.example", ADDRESS = PUBLIC + "/mcp", names = ["a", "b", "c"];
mkdirSync(remote, { mode: 0o700 });
const relay = { publicUrl: PUBLIC, googleClientId: "1-page.apps.googleusercontent.com", workspaceDomain: "example.test", port: freePort() };
for (const dir of h.dirs) startLocalRelay(workspaceId(dir), relay, remote);

const dirOf = (name: string) => h.dirs[names.indexOf(name)]!;
const json = (file: string) => { try { return JSON.parse(readFileSync(file, "utf8")); } catch { return null; } };
const file = () => json(connectorStatusPath(remote)), holder = () => Number(json(join(remote, "connector.lock"))?.pid) || 0;
/** The file as it is on the disk. Any write replaces it, so the inode changes even if the words are the same. */
const stamp = () => { const s = statSync(connectorStatusPath(remote)); return s.ino + " " + s.mtimeMs + " " + readFileSync(connectorStatusPath(remote), "utf8"); };
const pids: Record<string, number> = {}, nameOf = (pid: number) => names.find((n) => pids[n] === pid) ?? String(pid);

async function start(name: string, checkout = code) {
  const p = h.lm(checkout, ["agents", "start", "--mode", "claude"], dirOf(name));
  if (await p.exited) throw new Error("lm agents start: " + await new Response(p.stderr).text());
  await until("host " + name, async () => (await h.http("GET", "/agents", undefined, dirOf(name)).catch(() => null))?.status === 200);
  const port = new URL(h.local(dirOf(name)).base).port;
  pids[name] = Number(Bun.spawnSync(["/usr/sbin/lsof", "-nP", "-t", "-iTCP:" + port, "-sTCP:LISTEN"]).stdout.toString().trim());
}
async function stop(name: string, checkout = code) {
  if (await h.lm(checkout, ["agents", "stop"], dirOf(name)).exited) throw new Error("lm agents stop failed");
  await until("host " + name + " to end", () => !alive(pids[name]!));
}
/** What a person sees in each project: Settings, `lm remote` and the address for agents elsewhere. */
async function seen(running: string[]) {
  const settings = readConnectorStatus(remote);
  return Object.fromEntries(await Promise.all(running.map(async (name) => {
    const p = Bun.spawn([process.execPath, "--no-env-file", join(code, "packages/cli/src/main.ts"), "remote", "local", "status", "--json"], { cwd: dirOf(name), env: h.env, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    const command = JSON.parse(await new Response(p.stdout).text()), outside = (await h.http("GET", "/mcp/connections", undefined, dirOf(name))).json;
    return [name, [settings.state, command.state, outside.address ?? null].join(" ")];
  })));
}
const TRUE = "connected connected " + ADDRESS;
/** The file and every project say that this host's connector is connected. A host looks every 5 s, so each has looked. */
async function shows(what: string, name: string, running: string[]) {
  const ok = await until("", () => holder() === pids[name] && file()?.host === pids[name] && file()?.state === "connected" && file()?.mcpUrl === ADDRESS, 30_000);
  const was = ok && stamp();
  await Bun.sleep(6_500);
  check(what + ": the file is " + name + "'s, connected with the address, and nobody writes it again", ok && stamp() === was, { holder: nameOf(holder()), file: { ...file(), host: nameOf(file()?.host) } });
  const all = await seen(running);
  check(what + ": every project shows it", running.every((n) => all[n] === TRUE), all);
}
/** Until another host has the connector, no moment may show the dead host's "connected". Says who took over. */
async function takeover(gone: string) {
  const old = pids[gone]!, wrong = new Set<string>();
  let hosted = 0;
  const { hosted: address } = await import(join(code, "packages/cli/src/outside/ways.ts")) as { hosted(root: string): string | undefined };
  const took = await until("", () => {
    const next = file()?.host !== old;
    if (!next && readConnectorStatus(remote).state === "connected") wrong.add("Settings");
    if (!next && address(h.root)) { hosted++; wrong.add("address"); }
    return holder() !== old && holder() && next && file()?.state === "connected";
  }, 30_000);
  check(gone + " is gone: its \"connected\" is never shown", !wrong.size, [...wrong]);
  check(gone + " is gone: another host takes over", took, { holder: nameOf(holder()), file: file() });
  // A second host that took the lock would have started a connector within its next look.
  await Bun.sleep(6_000);
  let ps = "";
  while (!ps) ps = Bun.spawnSync(["/bin/ps", "-axo", "args="]).stdout.toString(); // Bun can lose the answer (task 1239).
  const connectors = ps.split("\n").filter((l) => l.includes("remoteConnectorChild.ts " + remote));
  check(gone + " is gone: exactly one connector runs", connectors.length === 1, connectors);
  return nameOf(holder());
}

try {
  if (before) {
    const old = resolve(before);
    for (const n of names) await start(n, old);
    await until("the old version to connect", () => holder() && alive(holder()));
    for (const n of names) { await stop(n, old); await start(n); }
    await until("", () => file()?.state === "connected", 30_000);
    await shows("after the update", nameOf(holder()), names);
    for (const n of names) await stop(n);
  } else {
    const [first, second, third] = [...order!] as [string, string, string];
    await start(first);
    await until("the connector", () => file()?.state === "connected" && file()?.mcpUrl, 60_000);
    await start(second); await start(third);
    await shows("three hosts", first, names);
    await stop(third);
    await shows(third + " stopped", first, [first, second]);
    await start(third);
    await shows(third + " came back", first, names);

    await stop(first);
    const next = await takeover(first), last = next === second ? third : second;
    await shows(next + " took over after a stop", next, [next, last]);
    process.kill(pids[next]!, "SIGKILL");
    await until("the host to die", () => !alive(pids[next]!));
    await takeover(next);
    await shows(last + " took over after a crash", last, [last]);
    await start(first); await start(next);
    await shows("both are back", last, names);
    process.kill(pids[last]!, "SIGKILL");
    await until("the host to die", () => !alive(pids[last]!));
    const heir = await takeover(last);
    await shows(heir + " took over from a crash that two hosts saw", heir, [first, next]);
    for (const n of [first, next]) await stop(n);

    // After a restart of the Mac. The lock is as an LM before task 1361 wrote it, then as one writes it now.
    const other = Bun.spawn(["/bin/sleep", "600"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" }), hour = Date.now() - 3_600_000;
    appendFileSync(join(h.home, "pids.log"), other.pid + " " + Date.now() + "\n");
    for (const [what, more] of [["an older", {}], ["this", { born: hour }]] as const) {
      writeFileSync(join(remote, "connector.lock"), JSON.stringify({ pid: other.pid, at: new Date(hour).toISOString(), ...more }), { mode: 0o600 });
      await start(first);
      await shows("another program has the number in the lock of " + what + " LM", first, [first]);
      await stop(first);
    }
    check("that program was left alone", other.exitCode === null && alive(other.pid));
  }
} catch (e) { check("the run ends", false, (e as Error).message); }
check("no process of this run is left", await h.end());
finish();

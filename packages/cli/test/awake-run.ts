// Task 1242: two real LM hosts of two projects in a throwaway HOME, with a stub `claude` that works until it is told to
// stop. Whether they keep the Mac awake is read from macOS's own list (pmset -g assertions), never from LM.
// It holds off this Mac's sleep for less than a minute and changes no setting outside the throwaway HOME.
//
//   bun packages/cli/test/awake-run.ts
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { alive, checks, HERE, realHosts, until } from "./realHosts";

const claude = (notes: string) => `const dir = ${JSON.stringify(notes)};
const send = (x) => { try { fs.writeSync(1, JSON.stringify({ session_id: "s-" + process.pid, ...x }) + "\\n"); } catch {} };
for await (const line of console) {
  const m = JSON.parse(line);
  if (m.type !== "user") continue;
  const c = m.message.content, name = /BUSY (\\w+)/.exec(typeof c === "string" ? c : c.map((b) => b.text ?? "").join("\\n"))?.[1];
  send({ type: "command_lifecycle", command_uuid: m.uuid, state: "started" });
  send({ type: "system", subtype: "init", model: "stub" });
  if (name) fs.writeFileSync(dir + "/busy-" + name, String(process.pid));
  while (name && !fs.existsSync(dir + "/go-" + name)) await Bun.sleep(25);
  send({ type: "assistant", message: { content: [{ type: "text", text: "Done." }], usage: { input_tokens: 10, output_tokens: 5 } } });
  send({ type: "result", subtype: "success", is_error: false, num_turns: 1, result: "Done.", origin: { kind: "unclassified" } });
  process.exit(0);
}
`;
const run = (...argv: string[]) => Bun.spawnSync(argv, { stdin: "ignore", stderr: "ignore" }).stdout.toString();
/** The hosts that macOS lists as keeping the Mac awake through caffeinate. */
const holders = () => [...run("/usr/bin/pmset", "-g", "assertions").matchAll(/pid (\d+)\(caffeinate\):.*PreventUserIdleSystemSleep/g)]
  .flatMap(([, pid]) => run("/bin/ps", "-o", "command=", "-p", pid!).match(/caffeinate -i -w (\d+)/)?.[1] ?? []).map(Number);
const h = await realHosts("SIGKILL", ["one", "two"], claude), [one, two] = h.dirs as [string, string];
const { check, finish } = checks();
const settings = (dir: string, body?: object) => h.http(body ? "PATCH" : "GET", "/agents/settings", body, dir);
const seconds = async (ok: () => boolean, ms = 60_000) => { const from = Date.now(); return await until("", ok, ms) ? Math.round((Date.now() - from) / 100) / 10 : undefined; };
try {
  await h.start(HERE);
  const other = h.lm(HERE, ["serve", "--agents", "--mode", "claude", "--local-only", "--parallel-workers", "20", "--port", "0"], two);
  await until("the second host", async () => (await settings(two).catch(() => null))?.status === 200);
  const holds = (pid: number) => holders().includes(pid);
  const off = (await settings(one)).json.awake;
  check("off by default", off && !off.on && !off.battery && !off.holding, off);
  await h.say("orchestrator", "BUSY early");
  await until("the agent to work", () => h.lines("busy-early").length);
  await Bun.sleep(6000); // One tick and more.
  check("while it is off, an agent that works holds nothing off", !holds(h.pid) && !holds(other.pid));
  await settings(one, { keepAwake: true, keepAwakeOnBattery: true });
  check("switched on in one project, it is on in the other", (await settings(two)).json.awake.on === true);
  check("the project whose agent works keeps the Mac awake", await seconds(() => holds(h.pid), 15_000) !== undefined);
  check("the other project, where nobody works, does not", !holds(other.pid));
  await h.say("orchestrator", "BUSY later", undefined, two);
  check("it does once its own agent works", await seconds(() => holds(other.pid), 30_000) !== undefined);
  writeFileSync(join(h.stub, "go-early"), "");
  const after = await seconds(() => !holds(h.pid));
  check("after the work it lets go within a minute", after !== undefined, after);
  check("the other project still keeps the Mac awake", holds(other.pid) && alive(other.pid));
  other.kill("SIGKILL");
  const crash = await seconds(() => !holds(other.pid), 15_000);
  check("after a crash of the host nothing keeps the Mac awake", crash !== undefined && !holders().some((pid) => pid === h.pid || pid === other.pid), crash);
  console.log(`let go ${after} s after the work, ${crash} s after the crash`);
} catch (e) { check("the run", false, String(e)); }
check("no process of this run is left", await h.end());
finish();

// One LM that supervises the remote connector, as a process of its own: bun connectorHost.ts <remote folder> <name> [pause]
//
// Lock, process numbers and start times are real. Only the connector is a stand-in: it writes <name> to starts.log and
// says that it is connected. pause: when it finds the lock's holder dead, it writes "<name>.paused" and goes on once
// "<name>.go" exists. So a test can put another LM exactly between the look and the taking.
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { RemoteConnector } from "../../src/remoteConnector";

const [dir, name, pause] = process.argv.slice(2) as [string, string, string?];
const entry = join(dir, name + ".connector.ts"), at = (what: string) => join(dir, name + "." + what);
writeFileSync(entry, `require("node:fs").appendFileSync(${JSON.stringify(join(dir, "starts.log"))}, ${JSON.stringify(name + "\n")});
console.log('{"event":"relay.open"}');
for await (const _ of Bun.stdin.stream()) {}
`);
const alive = (pid: number) => {
  try { process.kill(pid, 0); return true; } catch { /* It is gone. */ }
  if (pause && !existsSync(at("go"))) {
    writeFileSync(at("paused"), "");
    while (!existsSync(at("go"))) Bun.sleepSync(2);
  }
  return false;
};
const lm = new RemoteConnector({ dir, entry, pollMs: 50, alive, log: () => {} });
lm.start();
appendFileSync(at("looked"), lm.status().state + "\n");
process.on("SIGTERM", () => void lm.stop().then(() => process.exit(0)));
setInterval(() => {}, 1000);

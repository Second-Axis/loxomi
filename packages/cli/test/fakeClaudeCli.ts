// A FAKE `claude` executable that records the environment of each agent turn. No real binary, credential or provider
// call is involved. A /bin/sh wrapper writes the environment it was started with (this sandbox strips the environment of
// bun processes) and runs a Bun program that answers --version, or ends the turn.
import { chmodSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const WRAPPER = (bun: string) => `#!/bin/sh
D="$(/usr/bin/dirname "$0")"
/usr/bin/env > "$D/envdump.$$"
exec "${bun}" "$D/fake.js" "$D/envdump.$$" "$@"
`;

const PROGRAM = String.raw`
const fs = require("fs"), path = require("path");
const D = path.dirname(process.argv[1]);
const ENV = {};
for (const line of fs.readFileSync(process.argv[2], "utf8").split("\n")) { const i = line.indexOf("="); if (i > 0) ENV[line.slice(0, i)] = line.slice(i + 1); }
fs.unlinkSync(process.argv[2]);
for (const k of ["PWD", "SHLVL", "_", "OLDPWD"]) delete ENV[k]; // added by the wrapper's shell
(async () => {
  if (process.argv[3] === "--version") { process.stdout.write(fs.readFileSync(path.join(D, "version"), "utf8")); process.exit(0); }
  const k = fs.readdirSync(D).filter((x) => x.startsWith("agent-env.")).length + 1;
  fs.writeFileSync(path.join(D, "agent-env." + k), JSON.stringify(Object.entries(ENV).sort(([a], [b]) => a < b ? -1 : 1)));
  for await (const line of console) {
    console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "s" }));
    console.log(JSON.stringify({ type: "result", subtype: "success", session_id: "s", result: "done" }));
    break;
  }
})();
`;

/** A fake `claude` in its own new directory under `parent` (claudeCodeVersion caches per path). */
export function fakeClaude(parent: string, version = "2.1.346 (Claude Code)") {
  const dir = mkdtempSync(join(parent, "fake-claude-"));
  const bin = join(dir, "claude");
  writeFileSync(join(dir, "fake.js"), PROGRAM);
  writeFileSync(bin, WRAPPER(process.execPath));
  chmodSync(bin, 0o755);
  writeFileSync(join(dir, "version"), version + "\n");
  return {
    bin,
    /** Each agent turn's whole environment, in order, as sorted [name, value] pairs. */
    agentEnvs: () => readdirSync(dir).filter((x) => x.startsWith("agent-env.")).sort().map((x) => readFileSync(join(dir, x), "utf8")),
  };
}

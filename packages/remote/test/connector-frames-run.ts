// One Connector in its own bun process for connector-frames.test.ts (#2687), so a frame that would end
// the process shows up as an exit code, not as a test-runner error. No network: a loopback relay, a
// verifier that refuses every token, a host that is never reached. stdin EOF ends it (no signal).
//   bun connector-frames-run.ts <ws://127.0.0.1:port/v1/connect> <workspace>
import { Connector } from "../src/connector";
import { AuthError } from "../src/google";

process.stdin.on("end", () => process.exit(0));
process.stdin.on("error", () => process.exit(0));
process.stdin.resume();
const [relayUrl, workspace] = process.argv.slice(2) as [string, string];
const connector = new Connector({
  relayUrl, connectorId: "home", secret: "connector-secret-frames-0123456789", workspaces: [workspace],
  allowInsecureRelay: true, reconnect: false,
  verify: async () => { throw new AuthError("bad signature"); },
  baseFor: async () => "http://127.0.0.1:9",
  log: (event, detail = {}) => console.log(JSON.stringify({ event, ...detail })),
});
await connector.start();

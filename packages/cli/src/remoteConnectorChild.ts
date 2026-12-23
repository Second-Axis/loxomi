// The connector process LM supervises (#1770 W-C).
// - LM keeps this process's stdin open; when LM exits for any reason, stdin
//   closes and the connector exits too, so a restarted LM never finds an orphan
//   holding the relay.
// - The settings come from connector.json in the directory LM names (argv[2]),
//   read here, so nothing about the relay rides in LM's environment.
import { applyChildEnv, readConnectorConfig } from "../../remote/src/connectorConfig";
import { reportRelayCloses } from "./remoteConnectorSocket";

process.stdin.on("end", () => process.exit(0));
process.stdin.on("error", () => process.exit(0));
process.stdin.resume();
const dir = process.argv[2];
try {
  if (!dir) throw new Error("no settings directory");
  const config = readConnectorConfig(dir);
  if (!config?.enabled) { console.error("connector: remote access is off"); process.exit(0); }
  // Only the allowlist plus the connector settings survive, whatever env this was started with.
  applyChildEnv(process.env, config, dir);
} catch (e) {
  console.error("connector: refusing to start: " + (e as Error).message);
  process.exit(1);
}
// Report every RELAY socket close so LM never shows "connected" while the connector is
// reconnecting (or has given up). Only the relay socket: the owner path's sockets to lm's
// events route close on every chat switch and must not look like a lost relay (#2687).
reportRelayCloses(process.env.REMOTE_RELAY_URL ?? "");
// The owner path also serves remote machines and routes to any project (docs/REMOTE-MACHINES.md).
const { remoteClients } = await import("./machines/remoteClients");
const { startConnector } = await import("../../remote/src/connector-main");
await startConnector({ owner: remoteClients() });

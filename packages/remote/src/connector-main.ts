// Connector entry point, run on the home machine next to lm.
//   REMOTE_RELAY_URL              wss://relay.<domain>/v1/connect
//   REMOTE_CONNECTOR_ID           e.g. home
//   REMOTE_WORKSPACES             JSON array of workspace ids to serve
//   REMOTE_GOOGLE_CLIENT_ID       same OAuth web client id as the relay
//   REMOTE_WORKSPACE_DOMAIN       Google Workspace domain
//   REMOTE_CONNECTOR_SECRET_FILE  0600 file holding the connector secret (default ~/.loxomi/remote/connector.secret)
// Members pair once with an admin-issued code. Bearers are held in memory only.
// The locally approved owner (owner.ts) uses the console's own typed dispatch.
// Exit codes: 1 = refused to start, 3 = replaced by another protocol-2
// connector (relay close 4001), 4 = replaced under an older relay (close 4000).
import { join } from "node:path";
import { Connector } from "./connector";
import { ownerDispatch, type OwnerDispatch } from "./ownerBridge";
import { googleVerifier } from "./google";
import { baseFor, privateText, remoteDir } from "./host";

/** Starts the connector. LM's child (packages/cli/src/remoteConnectorChild.ts) passes an owner
 *  dispatch that also serves remote machines; run directly, it is the console's own dispatch. */
export async function startConnector(o: { owner?: OwnerDispatch } = {}) {
  try {
    const env = process.env;
    for (const k of ["REMOTE_RELAY_URL", "REMOTE_CONNECTOR_ID", "REMOTE_WORKSPACES", "REMOTE_GOOGLE_CLIENT_ID", "REMOTE_WORKSPACE_DOMAIN"])
      if (!env[k]?.trim()) throw new Error(k + " is required");
    const connector = new Connector({
      relayUrl: env.REMOTE_RELAY_URL!,
      connectorId: env.REMOTE_CONNECTOR_ID!,
      secret: privateText(env.REMOTE_CONNECTOR_SECRET_FILE || join(remoteDir(), "connector.secret")),
      workspaces: JSON.parse(env.REMOTE_WORKSPACES!),
      verify: googleVerifier({ clientId: env.REMOTE_GOOGLE_CLIENT_ID!.trim(), domain: env.REMOTE_WORKSPACE_DOMAIN!.trim() }),
      baseFor: id => baseFor(id),
      owner: o.owner ?? ownerDispatch(),
      onReplaced: code => {
        console.error(code === 4001 ? "connector: another connector is connected; stopping." : "connector: replaced by an older relay; stopping.");
        process.exit(code === 4001 ? 3 : 4);
      },
    });
    await connector.start();
  } catch (e) {
    console.error("connector: refusing to start: " + (e as Error).message);
    process.exit(1);
  }
}

if (import.meta.main) await startConnector();

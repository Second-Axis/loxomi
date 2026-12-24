// Connector entry point, run on the home machine next to lm.
//   REMOTE_RELAY_URL              wss://relay.<domain>/v1/connect
//   REMOTE_LOCAL_RELAY            1 when the relay runs on this machine: allows ws://127.0.0.1:<port>/v1/connect, no other ws://
//   REMOTE_CONNECTOR_ID           e.g. home
//   REMOTE_WORKSPACES             JSON array of workspace ids to serve
//   REMOTE_GOOGLE_CLIENT_ID       same OAuth web client id as the relay
//   REMOTE_GOOGLE_NATIVE_CLIENT_ID  optional: LM.app's own Google client id, same as the relay
//   REMOTE_WORKSPACE_DOMAIN       Google Workspace domain. Without one, set REMOTE_OWNER_EMAIL:
//   REMOTE_OWNER_EMAIL            only this Google account, the bound owner and Factory teammates get in (invited.ts)
//   REMOTE_CONNECTOR_SECRET_FILE  0600 file holding the connector secret (default ~/.loxomi/remote/connector.secret)
// Members pair once with an admin-issued code. Pairings are kept sealed in members.json (enrollment.ts).
// The locally approved owner (owner.ts) uses the console's own typed dispatch.
// Exit codes: 1 = refused to start, 3 = replaced by another protocol-2
// connector (relay close 4001), 4 = replaced under an older relay (close 4000).
import { join } from "node:path";
import { Connector } from "./connector";
import { StoredEnrollments } from "./enrollment";
import { memberDispatch, ownerDispatch, type OwnerDispatch } from "./ownerBridge";
import { googleVerifier } from "./google";
import { baseFor, privateText, remoteDir } from "./host";
import { hostTeammates, invitedOnly } from "./invited";

/** Starts the connector. LM's child (packages/cli/src/remoteConnectorChild.ts) passes an owner
 *  dispatch that also serves remote machines; run directly, it is the console's own dispatch. */
export async function startConnector(o: { owner?: OwnerDispatch } = {}) {
  try {
    const env = process.env;
    for (const k of ["REMOTE_RELAY_URL", "REMOTE_CONNECTOR_ID", "REMOTE_WORKSPACES", "REMOTE_GOOGLE_CLIENT_ID"])
      if (!env[k]?.trim()) throw new Error(k + " is required");
    const domain = env.REMOTE_WORKSPACE_DOMAIN?.trim() ?? "", ownerEmail = env.REMOTE_OWNER_EMAIL?.trim() ?? "";
    if (!domain && !ownerEmail) throw new Error("REMOTE_WORKSPACE_DOMAIN is required (or REMOTE_OWNER_EMAIL, for sign-in without a Google Workspace domain)");
    const owner = o.owner ?? ownerDispatch();
    const verify = googleVerifier({ clientId: env.REMOTE_GOOGLE_CLIENT_ID!.trim(), nativeClientId: env.REMOTE_GOOGLE_NATIVE_CLIENT_ID?.trim(), domain });
    const connector = new Connector({
      relayUrl: env.REMOTE_RELAY_URL!,
      connectorId: env.REMOTE_CONNECTOR_ID!,
      secret: privateText(env.REMOTE_CONNECTOR_SECRET_FILE || join(remoteDir(), "connector.secret")),
      workspaces: JSON.parse(env.REMOTE_WORKSPACES!),
      verify: domain ? verify : invitedOnly({ verify, ownerEmail, teammates: hostTeammates(owner) }),
      allowInsecureRelay: env.REMOTE_LOCAL_RELAY === "1",
      baseFor: id => baseFor(id),
      owner,
      credentials: new StoredEnrollments(remoteDir()),
      member: memberDispatch(),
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

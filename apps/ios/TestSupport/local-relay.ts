// A local remote-access stack for testing the iOS app's relay path. It contacts no Google
// service and no deployed relay:
// - a fake Google issuer (packages/remote/test/fixtures.ts) signs ID tokens for owner@corp.example.com
// - the real Relay (packages/remote/src/relay.ts) on 127.0.0.1
// - the real Connector with LM's owner path (packages/cli/src/machines/remoteClients.ts: machines,
//   routing to any project, and the console's bridge), serving the isolated test host's project,
//   and an owner binding for that identity
// - a page server with config.js, as the hosted remote-access page has
//
//   HOME=/tmp/lm-ios-test/h1 bun apps/ios/TestSupport/local-relay.ts [--project Atlas] [--page-port 4700] [--relay-port 4701] [--unbound] [--relay-from <checkout>]
//
// Run it with the same throwaway HOME as test-host.ts, and with LM_SSH_CONFIG when it should reach
// an SSH test machine. The owner path finds hosts the way it does in production, through
// $HOME/.loxomi/servers/<workspace>.json and LM's machine links. --unbound
// skips the owner binding, so the app shows the owner-access request instead. --relay-from runs the relay of another
// checkout of LM, such as the released one, with this checkout's connector.
// It writes $HOME/lm-local-relay.json: { page, relay, workspace, idToken }.
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join, resolve } from "node:path";
import { Connector } from "../../../packages/remote/src/connector.ts";
import { googleVerifier, type Identity } from "../../../packages/remote/src/google.ts";
import { approveOwner, ownerState, requestOwner } from "../../../packages/remote/src/owner.ts";
import { remoteClients } from "../../../packages/cli/src/machines/remoteClients.ts";
import { CLIENT_ID, DOMAIN, issuer } from "../../../packages/remote/test/fixtures.ts";

const arg = (name: string, fallback?: string) => {
  const i = process.argv.indexOf("--" + name);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const HOME = resolve(process.env.HOME ?? "");
if (!process.env.HOME || ["/Users/", "/home/"].map((d) => resolve(d + userInfo().username)).includes(HOME)) {
  console.error("Set HOME to the test host's throwaway HOME. This relay never runs in your real home.");
  process.exit(2);
}
const { Relay } = await import(join(resolve(arg("relay-from", join(import.meta.dir, "../../.."))!), "packages/remote/src/relay.ts")) as
  typeof import("../../../packages/remote/src/relay.ts");
const project = arg("project", "Atlas")!;
const pagePort = Number(arg("page-port", "4700"));
const relayPort = Number(arg("relay-port", "4701"));
const host = JSON.parse(readFileSync(join(HOME, "lm-test-host-" + project + ".json"), "utf8")) as { workspace: string; base: string };
const workspace = host.workspace;
const OWNER = "owner@" + DOMAIN;
const identity: Identity = { email: OWNER, sub: "sub-" + OWNER, hd: DOMAIN };

const iss = await issuer();
const page = "http://127.0.0.1:" + pagePort + "/";
const origin = "http://127.0.0.1:" + pagePort;
const relayUrl = "http://127.0.0.1:" + relayPort;

// The hosted page's public config (packages/remote/scripts/build-web.mjs writes the same line).
const configJS = "window.LOXOMI_REMOTE = Object.freeze(" + JSON.stringify({ relayUrl, clientId: CLIENT_ID, domain: DOMAIN }) + ");\n";
Bun.serve({ hostname: "127.0.0.1", port: pagePort, fetch(req) {
  const path = new URL(req.url).pathname;
  if (path === "/config.js") return new Response(configJS, { headers: { "content-type": "text/javascript" } });
  if (path === "/") return new Response("<!doctype html><title>LM remote access (local test)</title>", { headers: { "content-type": "text/html" } });
  return new Response("Not found", { status: 404 });
} });

const secret = randomBytes(32).toString("hex");
const relay = new Relay({
  config: { domain: DOMAIN, clientId: CLIENT_ID, allowedOrigin: origin, host: "127.0.0.1", port: relayPort,
    connectors: [{ id: "home", secretSha256: createHash("sha256").update(secret).digest("hex"), workspaces: [{ id: workspace, name: project }] }] },
  verify: googleVerifier({ clientId: CLIENT_ID, domain: DOMAIN, fetchJwks: iss.jwks }),
  log: () => {},
}).start();

const ownerDir = join(HOME, ".loxomi", "remote");
mkdirSync(ownerDir, { recursive: true, mode: 0o700 });
if (!process.argv.includes("--unbound")) {
  requestOwner(identity, workspace, ownerDir);
  const handle = ownerState(workspace, ownerDir).pending.find((p) => p.email === OWNER)!.handle;
  approveOwner({ handle, email: OWNER, workspace }, ownerDir);
}

const connector = new Connector({
  relayUrl: relayUrl.replace("http:", "ws:") + "/v1/connect", connectorId: "home", secret, workspaces: [workspace],
  verify: googleVerifier({ clientId: CLIENT_ID, domain: DOMAIN, fetchJwks: iss.jwks }),
  baseFor: async () => host.base, allowInsecureRelay: true, log: () => {}, ownerDir,
  // The owner path as LM's connector child runs it (remoteConnectorChild.ts): machine ops, routing
  // to any project, and the console's bridge, which finds hosts in $HOME/.loxomi/servers.
  owner: remoteClients(),
});
await connector.start();

const idToken = await iss.token(OWNER);
const info = { page, relay: relayUrl, workspace, email: OWNER, idToken };
writeFileSync(join(HOME, "lm-local-relay.json"), JSON.stringify(info, null, 2), { mode: 0o600 });
console.log(JSON.stringify({ ...info, idToken: idToken.slice(0, 12) + "…" }));
console.log("Local relay ready. ID token (valid 1 hour) in " + join(HOME, "lm-local-relay.json"));

const shutdown = () => { connector.stop(); relay.stop(); process.exit(0); };
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

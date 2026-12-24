// Relay entry point. Configuration comes from the environment only; see docs/REMOTE-HOSTING.md.
// Run it behind a TLS terminator. The relay itself speaks plain HTTP on REMOTE_HOST:PORT.
// With REMOTE_WEB_DIR it also serves the built page, so one address is the whole deployment.
// LM's local mode (packages/cli/src/remoteRelayChild.ts) runs this same file.
import { relayConfig } from "./config";
import { googleVerifier } from "./google";
import { Relay } from "./relay";

try {
  const config = relayConfig(process.env);
  const relay = new Relay({ config, verify: googleVerifier({ clientId: config.clientId, nativeClientId: config.nativeClientId, domain: config.domain }) }).start();
  relay.log("relay.start", { url: relay.url, domain: config.domain, page: !!config.webDir, connectors: config.connectors.map(c => c.id) });
} catch (e) {
  console.error("relay: refusing to start: " + (e as Error).message);
  process.exit(1);
}

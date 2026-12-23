// Relay entry point. Configuration comes from the environment only; see docs/REMOTE-HOSTING.md.
// Run it behind a TLS terminator. The relay itself speaks plain HTTP on REMOTE_HOST:PORT.
import { relayConfig } from "./config";
import { googleVerifier } from "./google";
import { Relay } from "./relay";

try {
  const config = relayConfig(process.env);
  const relay = new Relay({ config, verify: googleVerifier({ clientId: config.clientId, domain: config.domain }) }).start();
  relay.log("relay.start", { url: relay.url, domain: config.domain, connectors: config.connectors.map(c => c.id) });
} catch (e) {
  console.error("relay: refusing to start: " + (e as Error).message);
  process.exit(1);
}

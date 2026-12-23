// A local relay and connector for testing remote clients (iOS app, hosted web UI)
// against an isolated LM host, with no Google sign-in and nothing on the internet.
//
//   HOME=<isolated home> bun scripts/machines-test/relay.ts <gateway project dir> [port]
//
// The gateway project needs a running isolated LM host first:
//   (cd <gateway project dir> && HOME=<isolated home> lm agents start --local-only)
// Then send, for example:
//   curl -s http://127.0.0.1:8790/v1/factory -H "origin: http://127.0.0.1:8791" \
//     -H "authorization: Bearer $TOKEN" -H "content-type: application/json" \
//     -d '{"op":"machines","project":"<gateway id>"}'
// The test identity is the bound owner of the gateway project. The token is a
// fixed test string that only this process accepts. Ctrl-C stops both.
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { AuthError, type Identity } from "../../packages/remote/src/google";
import { Relay } from "../../packages/remote/src/relay";
import { Connector } from "../../packages/remote/src/connector";
import { baseFor } from "../../packages/remote/src/host";
import { workspaceId } from "../../packages/cli/src/agentStore";
import { remoteClients } from "../../packages/cli/src/machines/remoteClients";

const dir = process.argv[2];
if (!dir) { console.error("usage: bun scripts/machines-test/relay.ts <gateway project dir> [port]"); process.exit(2); }
if (!process.env.HOME || resolve(process.env.HOME) === resolve("/Users", process.env.USER ?? "")) {
  console.error("Run with HOME set to an isolated test home, never your own.");
  process.exit(2);
}
const port = Number(process.argv[3] ?? 8790);
// The host registers under its working directory as the OS reports it (/tmp is /private/tmp on macOS).
const gateway = workspaceId(realpathSync(resolve(dir)));
const origin = "http://127.0.0.1:" + (port + 1);
const token = process.env.LM_TEST_TOKEN ?? "test-owner-token-" + randomBytes(12).toString("hex");
const identity: Identity = { email: "owner@lm-test.local", sub: "lm-test-owner", hd: "lm-test.local", exp: Math.floor(Date.now() / 1000) + 24 * 3600 };
const verify = async (t: string): Promise<Identity> => { if (t !== token) throw new AuthError("unknown test token"); return identity; };

// The bound owner of the gateway project, as the Mac's owner approval would write it.
const ownerDir = join(homedir(), ".loxomi", "remote-test");
mkdirSync(ownerDir, { recursive: true, mode: 0o700 });
writeFileSync(join(ownerDir, "owner.json"), JSON.stringify({ version: 1, sub: identity.sub, email: identity.email, hd: identity.hd,
  workspaces: [gateway], approvedAt: Date.now(), expiresAt: Date.now() + 24 * 3600_000 }), { mode: 0o600 });

const secret = randomBytes(32).toString("hex");
const relay = new Relay({
  config: { domain: "lm-test.local", clientId: "lm-test.apps.googleusercontent.com", allowedOrigin: origin, host: "127.0.0.1", port,
    connectors: [{ id: "home", secretSha256: createHash("sha256").update(secret).digest("hex"), workspaces: [{ id: gateway, name: "Gateway" }] }] },
  verify, rateLimit: 10_000,
}).start();
const connector = new Connector({
  relayUrl: "ws://127.0.0.1:" + port + "/v1/connect", allowInsecureRelay: true, connectorId: "home", secret,
  workspaces: [gateway], verify, baseFor: (id) => baseFor(id), owner: remoteClients(), ownerDir,
});
await connector.start();
console.log(JSON.stringify({ relay: relay.url, origin, token, gateway, email: identity.email }));
const stop = () => { connector.stop(); relay.stop(); process.exit(0); };
process.on("SIGINT", stop);
process.on("SIGTERM", stop);

// The relay LM runs on this machine in local mode (docs/REMOTE-HOSTING.md). It builds the same
// relay.js and page any other host would run (packages/remote/scripts/build-relay.ts), for the
// owner's public address, then runs them with the page served from the relay's own origin.
// - LM keeps this process's stdin open; when LM exits for any reason, so does the relay.
// - The settings come from connector.json in the directory LM names (argv[2]). connector.secret
//   is read here only to hash it: the relay's settings hold the SHA-256, never the secret.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { CHILD_ENV_KEEP, connectorSecretPath, localRelayEnv, readConnectorConfig } from "../../remote/src/connectorConfig";
import { privateText } from "../../remote/src/host";
import { knownPaths } from "./machines/projects";

process.stdin.on("end", () => process.exit(0));
process.stdin.on("error", () => process.exit(0));
process.stdin.resume();
const dir = process.argv[2];
let start = "";
try {
  if (!dir) throw new Error("no settings directory");
  const config = readConnectorConfig(dir);
  if (!config?.enabled || !config.local) { console.error("relay: the relay on this machine is off"); process.exit(0); }
  for (const k of Object.keys(process.env)) if (!CHILD_ENV_KEEP.includes(k)) delete process.env[k];
  const known = knownPaths(join(homedir(), ".loxomi"));
  const artifact = join(dir, "relay");
  const env = localRelayEnv(config, { webDir: join(artifact, "page"), name: (id) => known.get(id)?.name.slice(0, 80) || "LM",
    secretSha256: createHash("sha256").update(privateText(connectorSecretPath(dir))).digest("hex") });
  const built = spawnSync(process.execPath, [join(import.meta.dir, "../../remote/scripts/build-relay.ts"), artifact], { encoding: "utf8", env: {
    ...process.env as Record<string, string>, REMOTE_SAME_ORIGIN: "1",
    REMOTE_RELAY_URL: config.local.publicUrl, REMOTE_GOOGLE_CLIENT_ID: config.googleClientId,
    // LM.app's Google client: the page's config.js publishes both values, the relay itself gets only the ID.
    ...(config.nativeClientId ? { REMOTE_GOOGLE_NATIVE_CLIENT_ID: config.nativeClientId } : {}),
    ...(config.nativeClientSecret ? { REMOTE_GOOGLE_NATIVE_CLIENT_SECRET: config.nativeClientSecret } : {}),
    ...(config.workspaceDomain ? { REMOTE_WORKSPACE_DOMAIN: config.workspaceDomain } : { REMOTE_SIGN_IN: "invited" }),
  } });
  if (built.status !== 0) throw new Error((built.stderr || built.error?.message || "the build failed").trim().split("\n").pop()!.replace(/^build-\w+: /, ""));
  start = pathToFileURL(join(artifact, "relay.js")).href;
  Object.assign(process.env, env);
} catch (e) {
  console.error("relay: refusing to start: " + (e as Error).message);
  process.exit(1);
}
await import(start);

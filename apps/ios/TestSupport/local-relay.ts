// A local remote-access stack for testing the iOS app's relay path. It contacts no Google
// service and no deployed relay:
// - a fake Google issuer (packages/remote/test/fixtures.ts) signs ID tokens for owner@corp.example.com
// - the real Relay (packages/remote/src/relay.ts) on 127.0.0.1
// - the real Connector with LM's owner path (packages/cli/src/machines/remoteClients.ts: machines,
//   routing to any project, and the console's bridge), serving the isolated test host's project,
//   and an owner binding for that identity
// - a page server with config.js, as the hosted remote-access page has
//
//   HOME=/tmp/lm-ios-test/h1 bun apps/ios/TestSupport/local-relay.ts [--project Atlas] [--page-port 4700] [--relay-port 4701] [--unbound] [--teammates] [--relay-from <checkout>]
//
// Run it with the same throwaway HOME as test-host.ts, and with LM_SSH_CONFIG when it should reach
// an SSH test machine. The owner path finds hosts the way it does in production, through
// $HOME/.loxomi/servers/<workspace>.json and LM's machine links. --unbound
// skips the owner binding, so the app shows the owner-access request instead. --relay-from runs the relay of another
// checkout of LM, such as the released one, with this checkout's connector.
// --teammates signs in the two people of test-host.ts --teammates, each with a one-time code, as the hosted page does.
// POST <page>/invited with an invitation does what the invited person does: LM.app's own join, with a stand-in for Google
// (packages/remote/test/fakeGoogle.ts), and then the code inside once more. It answers { joined, message, project, again }.
// It writes $HOME/lm-local-relay.json: { page, relay, workspace, idToken, teammates: { <name>: idToken } }.
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join, resolve } from "node:path";
import { Connector } from "../../../packages/remote/src/connector.ts";
import { googleVerifier, type Identity } from "../../../packages/remote/src/google.ts";
import { StoredEnrollments } from "../../../packages/remote/src/enrollment.ts";
import { approveOwner, ownerState, requestOwner } from "../../../packages/remote/src/owner.ts";
import { memberDispatch } from "../../../packages/remote/src/ownerBridge.ts";
import { remoteClients } from "../../../packages/cli/src/machines/remoteClients.ts";
import { writeConnectorConfig } from "../../../packages/remote/src/connectorConfig.ts";
import { fakeGoogle } from "../../../packages/remote/test/fakeGoogle.ts";
import { CLIENT_ID, DOMAIN } from "../../../packages/remote/test/fixtures.ts";
import { decodeInvite } from "../../factory-ui/lib/team/invite.ts";
import { join as joinTeam } from "../../factory-ui/lib/team/join.ts";
import { useKeys } from "../../factory-ui/lib/team/relay.ts";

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
const host = JSON.parse(readFileSync(join(HOME, "lm-test-host-" + project + ".json"), "utf8")) as { workspace: string; base: string; token: string; factory: string };
const workspace = host.workspace;
const OWNER = "owner@" + DOMAIN;
const identity: Identity = { email: OWNER, sub: "sub-" + OWNER, hd: DOMAIN };

// Google's two clients: the page's, and LM.app's own.
const MAC_CLIENT = "7-desktop.apps.googleusercontent.com", MAC_SECRET = "stand-in";
const google = await fakeGoogle({ clientId: MAC_CLIENT, secret: MAC_SECRET }), iss = google.iss;
const page = "http://127.0.0.1:" + pagePort + "/";
const origin = "http://127.0.0.1:" + pagePort;
const relayUrl = "http://127.0.0.1:" + relayPort;

// The hosted page's public config (packages/remote/scripts/build-web.mjs writes the same line).
const configJS = "window.LOXOMI_REMOTE = Object.freeze(" + JSON.stringify({ relayUrl, clientId: CLIENT_ID, domain: DOMAIN, nativeClientId: MAC_CLIENT, nativeClientSecret: MAC_SECRET }) + ");\n";
Bun.serve({ hostname: "127.0.0.1", port: pagePort, async fetch(req) {
  const path = new URL(req.url).pathname;
  if (path === "/invited" && req.method === "POST") return Response.json(await useInvitation(await req.text()));
  if (path === "/config.js") return new Response(configJS, { headers: { "content-type": "text/javascript" } });
  if (path === "/") return new Response("<!doctype html><title>LM remote access (local test)</title>", { headers: { "content-type": "text/html" } });
  return new Response("Not found", { status: 404 });
} });

const secret = randomBytes(32).toString("hex");
const relay = new Relay({
  config: { domain: DOMAIN, clientId: CLIENT_ID, allowedOrigin: origin, host: "127.0.0.1", port: relayPort,
    connectors: [{ id: "home", secretSha256: createHash("sha256").update(secret).digest("hex"), workspaces: [{ id: workspace, name: project }] }] },
  verify: googleVerifier({ clientId: CLIENT_ID, nativeClientId: MAC_CLIENT, domain: DOMAIN, fetchJwks: iss.jwks as never }),
  log: () => {},
}).start();

const ownerDir = join(HOME, ".loxomi", "remote");
mkdirSync(ownerDir, { recursive: true, mode: 0o700 });
if (!process.argv.includes("--unbound")) {
  requestOwner(identity, workspace, ownerDir);
  const handle = ownerState(workspace, ownerDir).pending.find((p) => p.email === OWNER)!.handle;
  approveOwner({ handle, email: OWNER, workspace }, ownerDir);
}

// Remote access as LM's settings have it, so the host puts the team's address in an invitation. LM takes only an https page there, so
// this one has a name, and requests to it go to the page above.
const NAMED = "https://lm.corp.example.com";
writeConnectorConfig({ version: 1, enabled: true, relayUrl: "wss://relay.corp.example.com/v1/connect", connectorId: "home", workspaces: [workspace],
  googleClientId: CLIENT_ID, nativeClientId: MAC_CLIENT, pageUrl: NAMED, workspaceDomain: DOMAIN }, ownerDir);

const connector = new Connector({
  relayUrl: relayUrl.replace("http:", "ws:") + "/v1/connect", connectorId: "home", secret, workspaces: [workspace],
  verify: googleVerifier({ clientId: CLIENT_ID, nativeClientId: MAC_CLIENT, domain: DOMAIN, fetchJwks: iss.jwks as never }),
  baseFor: async () => host.base, allowInsecureRelay: true, log: () => {}, ownerDir,
  // The owner path as LM's connector child runs it (remoteConnectorChild.ts): machine ops, routing
  // to any project, and the console's bridge, which finds hosts in $HOME/.loxomi/servers.
  owner: remoteClients(),
  credentials: new StoredEnrollments(ownerDir), member: memberDispatch(),
});
await connector.start();

/** An invited person's Mac: a new one each time, with nothing of LM's on it. */
async function useInvitation(message: string) {
  const invite = decodeInvite(message);
  if (!invite) return { joined: "bad_code", message: "No code in it." };
  const kept = new Map<string, string>(), web = globalThis.fetch;
  process.env.LM_TEAMS_GOOGLE = google.endpoints;
  process.env.LM_TEAMS_DIR = mkdtempSync(join(HOME, "their-mac-"));
  useKeys({ get: async t => kept.get(t), set: async (t, v) => { kept.set(t, v); return true; }, delete: async t => { kept.delete(t); } });
  const local = (s: string) => s.startsWith(NAMED) ? origin + s.slice(NAMED.length) : s;
  globalThis.fetch = Object.assign(((input, init) => {
    const headers = new Headers(init?.headers);
    if (headers.has("origin")) headers.set("origin", local(headers.get("origin")!));
    return web(typeof input === "string" ? local(input) : input, { ...init, headers });
  }) as typeof fetch, { preconnect: web.preconnect });
  try {
    google.state.who = invite.email;
    type Step = { id: string; state: string; url?: string; error?: { code: string; message: string }; joined?: { project: { name: string } } };
    let step = await joinTeam({ op: "join-start", code: message }) as Step;
    if (step.url) await web(step.url); // their browser: Google's page, and back to LM.app
    for (let i = 0; i < 300 && ["waiting", "joining"].includes(step.state); i++) { await Bun.sleep(50); step = await joinTeam({ op: "join-step", id: step.id }) as Step; }
    const again = await web(relayUrl + "/v1/factory", { method: "POST", headers: { "content-type": "application/json", origin, authorization: "Bearer " + await iss.token(invite.email) },
      body: JSON.stringify({ op: "enroll", project: invite.workspace, enrollmentToken: invite.code }) });
    return { joined: step.error?.code ?? step.state, message: step.error?.message, project: step.joined?.project.name,
      again: again.ok ? "let in" : (await again.json() as { code?: string }).code };
  } finally { globalThis.fetch = web; }
}

const idToken = await iss.token(OWNER);
const teammates: Record<string, string> = {};
if (process.argv.includes("--teammates")) for (const name of ["kabir.singh", "riya"]) {
  const post = async (url: string, method: string, headers: object, body: object) => {
    const res = await fetch(url, { method, headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
    if (!res.ok) throw new Error(method + " " + url + " -> " + res.status + " " + await res.text());
    return res.json() as Promise<{ enrollmentToken: string }>;
  };
  const id = name + "@" + DOMAIN, token = await iss.token(id);
  const { enrollmentToken } = await post(host.base + "/factories/" + host.factory + "/members/" + encodeURIComponent(id), "PUT",
    { authorization: "Bearer " + host.token }, { role: "user", reissue: true });
  await post(relayUrl + "/v1/factory", "POST", { authorization: "Bearer " + token, origin }, { op: "enroll", project: workspace, enrollmentToken });
  teammates[name] = token;
}
const info = { page, relay: relayUrl, workspace, email: OWNER, idToken, teammates };
writeFileSync(join(HOME, "lm-local-relay.json"), JSON.stringify(info, null, 2), { mode: 0o600 });
console.log(JSON.stringify({ ...info, idToken: idToken.slice(0, 12) + "…", teammates: Object.keys(teammates) }));
console.log("Local relay ready. ID token (valid 1 hour) in " + join(HOME, "lm-local-relay.json"));

const shutdown = () => { connector.stop(); relay.stop(); google.stop(); process.exit(0); };
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

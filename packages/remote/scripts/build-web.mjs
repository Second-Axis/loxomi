#!/usr/bin/env node
// Builds the hosted Factory UI into packages/remote/dist: static files for any HTTPS host,
// or for the relay itself (REMOTE_WEB_DIR).
// Steps: validate public config -> bundle the factory UI's Settings components
// with the relay transport (bundle-hosted.ts, run by bun) -> write index.html,
// config.js and logos -> scan everything emitted for leaks.
//
// Environment (all PUBLIC; nothing else is read into the bundle):
//   REMOTE_RELAY_URL         https://relay.<domain>   (origin only)
//   REMOTE_GOOGLE_CLIENT_ID  <id>.apps.googleusercontent.com
//   REMOTE_WORKSPACE_DOMAIN  <workspace domain>, or REMOTE_SIGN_IN=invited when there is none:
//                            the owner and Factory teammates sign in with any Google account
//   REMOTE_GOOGLE_NATIVE_CLIENT_ID, REMOTE_GOOGLE_NATIVE_CLIENT_SECRET
//                            optional: LM.app's own Google client (type "Desktop app"), which config.js then names, so
//                            that teammates can join from LM.app. Google can't keep a desktop app's secret confidential,
//                            so publishing it gives nothing away. The page's own (web) client is refused here.
//   REMOTE_SAME_ORIGIN       1 when the relay serves this page: REMOTE_RELAY_URL is then the page's
//                            own address, and the CSP's connect-src is 'self'
// Without any of the three, the values come from a public values file (the
// connector's fields: relayUrl wss://relay.<domain>/v1/connect, googleClientId,
// workspaceDomain, or ownerEmail without one, and optionally nativeClientId and
// nativeClientSecret): REMOTE_PUBLIC_CONFIG=<path> when set, else
// packages/remote/remote.local.json (git-ignored; the deployment's own values)
// when present, else the committed packages/remote/remote.public.json, which is
// unconfigured (empty values) in the repository.
// Unconfigured mode (REMOTE_UNCONFIGURED=1, or no values anywhere): emits the
// same app bundle with no config: it renders "This deployment is not
// configured", loads no Google script, and its CSP allows no connection.
// REMOTE_UNCONFIGURED=1 is allowed only when all three variables are absent.
// For publishing the genuine client before OAuth and the relay exist.
// Build inputs:
//   REMOTE_UI_ROOT   factory UI source root (default: apps/factory-ui). Read only.
//   REMOTE_WEB_OUT   output directory (default: packages/remote/dist)
//   BUN_BIN          bun executable (default: bun on PATH)
// An installed LM (LM.app, npm) has no factory UI sources. It carries this page's app.js, app.css,
// notices and logos in packages/remote/prebuilt (apps/desktop/scripts/bundle-lm.ts), and they are
// used as they are. They hold no configuration. A checkout never has that folder.
// Exits 1 on any missing/malformed value, missing Settings sources, a bundling
// error, or a leak (loopback address/route, owner/member token markers,
// private keys, a Google client secret other than the desktop client's in config.js, or the
// value of any secret-named build variable).

import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const pkg = join(dirname(fileURLToPath(import.meta.url)), "..");
const repo = join(pkg, "..", "..");
const env = process.env;
const out = resolve(env.REMOTE_WEB_OUT || join(pkg, "dist"));
const ui = resolve(repo, env.REMOTE_UI_ROOT || "apps/factory-ui");
const fail = msg => { console.error("build-web: " + msg); process.exit(1); };

let relay = (env.REMOTE_RELAY_URL || "").trim();
let clientId = (env.REMOTE_GOOGLE_CLIENT_ID || "").trim();
let domain = (env.REMOTE_WORKSPACE_DOMAIN || "").trim().toLowerCase();
let invited = env.REMOTE_SIGN_IN === "invited";
let nativeId = (env.REMOTE_GOOGLE_NATIVE_CLIENT_ID || "").trim();
let nativeSecret = (env.REMOTE_GOOGLE_NATIVE_CLIENT_SECRET || "").trim();
// Both or neither from one place: a Mac client never mixes with another deployment's values.
if ((nativeId || nativeSecret) && !clientId) fail("REMOTE_GOOGLE_NATIVE_CLIENT_ID and _SECRET go with REMOTE_GOOGLE_CLIENT_ID");
if (env.REMOTE_SIGN_IN && !invited) fail('REMOTE_SIGN_IN must be "invited" or unset');
const sameOrigin = env.REMOTE_SAME_ORIGIN === "1";
let unconfigured = env.REMOTE_UNCONFIGURED === "1";
let source = "environment", notConfigured = "";
if (!unconfigured && !relay && !clientId && !domain) {
  const file = env.REMOTE_PUBLIC_CONFIG ? resolve(env.REMOTE_PUBLIC_CONFIG)
    : [join(pkg, "remote.local.json"), join(pkg, "remote.public.json")].find(p => existsSync(p));
  if (!file || !existsSync(file)) fail(`public values file ${file || "packages/remote/remote.public.json"} does not exist`);
  const rel = relative(repo, file);
  source = rel.startsWith("..") || isAbsolute(rel) ? file : rel;
  let raw;
  try { raw = JSON.parse(readFileSync(file, "utf8")); } catch { fail(`${source} is not valid JSON`); }
  const o = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const blank = v => v == null || (typeof v === "string" && v.trim() === "");
  if (["relayUrl", "connectorId", "googleClientId", "workspaceDomain"].every(k => blank(o[k]))) {
    unconfigured = true;
    notConfigured = `remote access is not configured: no REMOTE_* values and ${source} has none. Building the page that says ` +
      `"This deployment is not configured." Put the deployment's values in packages/remote/remote.local.json.`;
  } else {
    // The file holds the connector's wss://relay.<domain>/v1/connect; the page needs the relay's https origin.
    let url;
    try { url = new URL(String(o.relayUrl)); } catch { fail(`${source}: relayUrl must be a wss:// URL`); }
    if (url.protocol !== "wss:") fail(`${source}: relayUrl must be a wss:// URL`);
    relay = "https://" + url.host;
    clientId = typeof o.googleClientId === "string" ? o.googleClientId.trim() : "";
    domain = typeof o.workspaceDomain === "string" ? o.workspaceDomain.trim().toLowerCase() : "";
    nativeId = typeof o.nativeClientId === "string" ? o.nativeClientId.trim() : "";
    nativeSecret = typeof o.nativeClientSecret === "string" ? o.nativeClientSecret.trim() : "";
    invited = !domain && typeof o.ownerEmail === "string" && o.ownerEmail.trim() !== "";
    if (!clientId || (!domain && !invited)) fail(`${source}: googleClientId and workspaceDomain (or ownerEmail, without a Google Workspace domain) are required`);
  }
}
let relayOrigin;
if (unconfigured) {
  // All or nothing: a partial config is a mistake, not an unconfigured build.
  if (relay || clientId || domain) fail("REMOTE_UNCONFIGURED=1 requires REMOTE_RELAY_URL, REMOTE_GOOGLE_CLIENT_ID and REMOTE_WORKSPACE_DOMAIN to be unset");
  if (notConfigured) console.error("build-web: " + notConfigured);
} else {
  if (!relay || !clientId || (!domain && !invited)) fail("REMOTE_RELAY_URL, REMOTE_GOOGLE_CLIENT_ID and REMOTE_WORKSPACE_DOMAIN (or REMOTE_SIGN_IN=invited) are required");
  if (domain && invited && source === "environment") fail("set REMOTE_WORKSPACE_DOMAIN or REMOTE_SIGN_IN=invited, not both");
  const from = source === "environment" ? "" : ` (from ${source})`;
  try { relayOrigin = new URL(relay).origin; } catch { fail("REMOTE_RELAY_URL must be a URL" + from); }
  if (relayOrigin !== relay || !relay.startsWith("https://")) fail("REMOTE_RELAY_URL must be a bare https origin" + from);
  if (!/^[A-Za-z0-9-]+\.apps\.googleusercontent\.com$/.test(clientId)) fail("REMOTE_GOOGLE_CLIENT_ID must be a Google OAuth web client id" + from);
  // The messages never hold a value: one of them may be a web client's secret.
  if (nativeId && !/^[A-Za-z0-9-]+\.apps\.googleusercontent\.com$/.test(nativeId)) fail("the Mac app's client ID (nativeClientId) must be a Google OAuth client id" + from);
  if (nativeId && nativeId === clientId) fail("the Mac app needs a Google client of its own, of type Desktop app, not the page's client" + from);
  if (nativeSecret && !nativeId) fail("the Mac app's client secret (nativeClientSecret) needs its client ID (nativeClientId)" + from);
  if (nativeSecret && !/^[A-Za-z0-9_-]{8,128}$/.test(nativeSecret)) fail("the Mac app's client secret (nativeClientSecret) is malformed" + from);
  if (domain && !/^(?:[a-z0-9-]+\.)+[a-z]{2,}$/.test(domain)) fail("REMOTE_WORKSPACE_DOMAIN must be a bare domain" + from);
}
if (out === ui || out.startsWith(ui + "/")) fail("REMOTE_WEB_OUT must not be inside the UI source root");

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

const bun = env.BUN_BIN || "bun";
if (isAbsolute(bun) && !existsSync(bun)) fail("BUN_BIN does not exist");
const prebuilt = join(pkg, "prebuilt");
const ready = existsSync(join(prebuilt, "app.js"));
if (ready) for (const name of readdirSync(prebuilt)) copyFileSync(join(prebuilt, name), join(out, name));
else {
  const b = spawnSync(bun, [join(pkg, "scripts", "bundle-hosted.ts"), ui, out], { encoding: "utf8", env: { PATH: env.PATH || "/usr/bin:/bin", HOME: env.HOME || "" } });
  if (b.error) fail("could not run bun: " + b.error.message);
  process.stdout.write(b.stdout || "");
  if (b.status !== 0) fail("bundling failed\n" + (b.stderr || ""));
}

const csp = unconfigured ? [
  "default-src 'none'", "script-src 'self'", "style-src 'self' 'unsafe-inline'", "connect-src 'none'",
  "img-src 'self' data:", "font-src 'self'", "base-uri 'none'", "form-action 'none'", "object-src 'none'",
].join("; ") : [
  "default-src 'none'",
  "script-src 'self' https://accounts.google.com/gsi/client",
  // Mantine injects CSS variables as inline style; no inline script is allowed.
  "style-src 'self' 'unsafe-inline' https://accounts.google.com/gsi/style",
  "frame-src https://accounts.google.com/gsi/",
  `connect-src ${sameOrigin ? "'self'" : relayOrigin} https://accounts.google.com/gsi/`,
  "img-src 'self' data: https://*.googleusercontent.com",
  "font-src 'self'",
  "base-uri 'none'", "form-action 'none'", "object-src 'none'",
].join("; ");

const GIS = '  <script src="https://accounts.google.com/gsi/client" async defer></script>\n';
let html = readFileSync(join(pkg, "web", "index.html"), "utf8").replace("__CSP__", csp);
if (unconfigured) {
  if (!html.includes(GIS)) fail("web/index.html no longer has the expected Google script line");
  html = html.replace(GIS, "");
}
writeFileSync(join(out, "index.html"), html);
writeFileSync(join(out, "config.js"), unconfigured
  ? "/* Remote access is not configured for this deployment. */\n"
  : "window.LOXOMI_REMOTE = Object.freeze(" + JSON.stringify({ relayUrl: relayOrigin, clientId, domain,
    ...(nativeId ? { nativeClientId: nativeId } : {}), ...(nativeSecret ? { nativeClientSecret: nativeSecret } : {}) }) + ");\n");
for (const logo of ready ? [] : ["loxomi-l-black.png", "loxomi-l-white.png"]) {
  const src = join(ui, "public", logo);
  if (existsSync(src)) copyFileSync(src, join(out, logo));
}

const forbidden = [
  /127\.0\.0\.1/, /localhost:3410/, /\/api\/factory/, /X-Factory/, /ownerToken/i, /lxf_member/,
  /\bsa[uh]_[A-Za-z0-9_-]{8,}/, /BEGIN [A-Z ]*PRIVATE KEY/, /\.loxomi\/servers/, /client_secret/i, /GOCSPX-/,
];
const secretValues = Object.entries(env)
  .filter(([k, v]) => /SECRET|TOKEN|PASSWORD|PRIVATE|CREDENTIAL|_KEY$/i.test(k) && v && v.length >= 8)
  .map(([, v]) => v);
if (nativeSecret) secretValues.push(nativeSecret);
const files = readdirSync(out).sort();
for (const name of files) {
  if (name.endsWith(".png")) continue;
  let text = readFileSync(join(out, name), "utf8");
  // config.js names the Mac app's client on purpose. That one field, and nothing else in any file, is exempt.
  if (nativeSecret && name === "config.js") text = text.replace(`"nativeClientSecret":${JSON.stringify(nativeSecret)}`, "");
  for (const re of forbidden) if (re.test(text)) fail(`${name} matches forbidden pattern ${re}`);
  for (const v of secretValues) if (text.includes(v)) fail(`${name} contains the value of a secret-named build variable`);
}
console.log(`build-web: wrote ${files.join(", ")} to ${out}${unconfigured ? " (unconfigured: fails closed)" : ` (values from ${source})`}`);

// Two computers of one team, for "Bring your agents" from start to end (task 981). Real: the owner's host, the relay, the
// connector, the checkout and the sessions on the teammate's computer, and `lm bring` there. Stand-ins on this Mac: Google,
// the owner's agents (a script) and the teammate's Claude Code (a program with fixed answers). No provider is contacted.
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { encodeInvite } from "../../../../apps/factory-ui/lib/team/invite";
import { relayConfig } from "../../../remote/src/config";
import { Connector } from "../../../remote/src/connector";
import { MemoryEnrollments } from "../../../remote/src/enrollment";
import { googleVerifier } from "../../../remote/src/google";
import { memberDispatch } from "../../../remote/src/ownerBridge";
import { makeLog } from "../../../remote/src/redact";
import { Relay } from "../../../remote/src/relay";
import { fakeGoogle } from "../../../remote/test/fakeGoogle";
import { CLIENT_ID, DOMAIN } from "../../../remote/test/fixtures";
import { FAKE_CLIENT_ID, FakeClaudeOAuth } from "../fakeClaudeOAuth";
import { bringHost, cleanHosts, type Script } from "./bringHost";
import { inventOwnAgents, inventPerson, SESSIONS } from "./inventedSessions";

export const GRETA = "greta@" + DOMAIN, NOAH = "noah@" + DOMAIN;
const SECRET = "s".repeat(40), LAUNCHER = join(import.meta.dir, "../../../../loxomi");

/** The setup agent on the owner's Mac: the price import becomes new, form care goes into the agent that the owner has, and
 *  release notes are left out where an agent writes them already. */
export const merging: Script = async (name, t, call) => {
  const task = Number(/delivers shared queue task (\d+)/.exec(t.instructions)?.[1]);
  if (name !== "setup" || !task) return;
  const b = await call("factory_brought", { task }), of = (id: string) => b.team.find((m: { id: string }) => m.id === id);
  const parts = b.brought.map((a: { id: string; name: string; broughtBefore: string | null; instructions: string }) => {
    const agent = a.broughtBefore ?? (/form/.test(a.id) ? "checkout-helper" : undefined);
    if (/release/.test(a.id) && of("release-writer")) return { brought: [a.id], action: "leave", agent: "release-writer", why: "It writes the release notes already, by the same rules." };
    if (!agent) return { brought: [a.id], action: "add", why: "Nobody in the team looks after this." };
    return { brought: [a.id], action: "change", agent, revision: of(agent).revision, summary: "Also makes its forms usable with a keyboard and a screen reader.", does: "Looks after the checkout and all its forms.",
      jobs: "Jobs about the checkout, a form, labels or focus.", why: "The checkout is where the forms are, so one agent should answer for both.", changed: "It cares for the forms of the checkout, not for every form.",
      instructions: "Look after the checkout. Never touch the payment provider.\n\nGo through every form of the checkout with the keyboard only. Each field has a visible label, and its error is tied to it with aria-describedby.\nRun `bun run axe` and accept no violation.\n\nTell the person who asked what you changed." };
  });
  await call("factory_merge", { task, version: b.version, request: "merge-" + crypto.randomUUID(), parts });
};

/** The owner's Mac with its relay. member: what a teammate's chats answer. */
export async function ownerSide(script: Script = merging) {
  const host = await bringHost(script);
  host.factory.spawn("orchestrator", "checkout-helper", "Checkout helper", "Look after the checkout. Never touch the payment provider.\n\nTell the person who asked what you changed.");
  host.factory.spawn("orchestrator", "release-writer", "Release writer", "Write the release notes from the merged pull requests. One line for each change a customer notices.");
  (host.roles as unknown as { addWorkers(): void }).addWorkers();
  const workspace = createHash("sha256").update(host.cwd).digest("hex"), google = await fakeGoogle({ clientId: CLIENT_ID, secret: "GOCSPX-stand-in" });
  const verify = googleVerifier({ clientId: CLIENT_ID, domain: DOMAIN, fetchJwks: google.iss.jwks as never });
  let config: Record<string, unknown> = {};
  const page = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (req) => new URL(req.url).pathname === "/config.js"
    ? new Response("window.LOXOMI_REMOTE = Object.freeze(" + JSON.stringify(config) + ");\n") : new Response("", { status: 404 }) });
  const PAGE = "http://127.0.0.1:" + page.port, quiet = makeLog(() => [], () => {});
  const relay = new Relay({ config: relayConfig({ REMOTE_WORKSPACE_DOMAIN: DOMAIN, REMOTE_GOOGLE_CLIENT_ID: CLIENT_ID, REMOTE_ALLOWED_ORIGIN: PAGE, PORT: "0",
    REMOTE_CONNECTORS: JSON.stringify([{ id: "home", secretSha256: createHash("sha256").update(SECRET).digest("hex"), workspaces: [{ id: workspace, name: "Shop" }] }]) },
    { allowInsecureOrigin: true }), verify, log: quiet }).start();
  config = { relayUrl: relay.url, clientId: CLIENT_ID, domain: DOMAIN, nativeClientId: CLIENT_ID, nativeClientSecret: "GOCSPX-stand-in" };
  const credentials = new MemoryEnrollments(fetch, { perMember: 1000, perWorkspace: 1000, windowMs: 1000 });
  let connector: Connector | undefined;
  /** Everything that a teammate's computer sent, as it left the relay for this Mac. */
  const arrived: string[] = [], member = memberDispatch();
  const online = async () => {
    connector = new Connector({ relayUrl: relay.url.replace("http", "ws") + "/v1/connect", connectorId: "home", secret: SECRET, workspaces: [workspace], verify, allowInsecureRelay: true,
      credentials, baseFor: async () => host.url, ownerDir: join(host.home, "remote"), log: quiet, retryMs: 50, owner: async () => Response.json({}), member,
      transport: (async (url: string, init?: RequestInit) => { if (typeof init?.body === "string") arrived.push(init.body); return fetch(url, init); }) as typeof fetch });
    await connector.start();
  };
  await online();
  return {
    host, google, workspace, page: PAGE, arrived, online, offline: () => connector?.stop(),
    /** What the owner sends a new person. */
    async invite(email: string) {
      const r = await host.http(host.O, "PUT", host.base + "/members/" + encodeURIComponent(email), { role: "user", reissue: true });
      return encodeInvite({ page: PAGE, workspace, code: r.json.enrollmentToken, email })!;
    },
    stop() { connector?.stop(); relay.stop(); page.stop(true); google.stop(); cleanHosts(); },
  };
}

const AXE = "Check every form with the keyboard only, from the first field to the button.\n\nEvery field has a visible label. An error is tied to its field with `aria-describedby`, and focus goes to the first field that has one.\nRun `bun run axe`. Zero violations, also for contrast below 4.5.\nTest at 200% zoom last.\n\nDone means: axe is clean and every form works without a mouse.";
const IMPORT = "Look after the nightly price import.\n\n1. Compare the number of rows in the file with the number in the table.\n2. Look in `logs/import.log` for rejected rows.\n3. Fix the parser, never the file. A price that can't be read stops the import for that supplier.\n\nDo a dry run first and show the ten largest price changes. Ask when one is above 30 percent.";
export const STUDIED = {
  agents: [
    { id: "form-accessibility", name: "Form accessibility", does: "Makes forms usable with a keyboard and a screen reader.", jobs: "Jobs about a form, its labels, its errors or focus.", basedOn: "In 5 of your 12 sessions you went through a form with the keyboard and asked for axe without a violation.",
      instructions: AXE, useSkills: [], newSkills: [], schedule: [] },
    { id: "price-import", name: "Price import", does: "Keeps the nightly price import complete and stops it when a price can't be read.", jobs: "Jobs about skipped rows, a changed supplier file or wrong prices.", basedOn: "In 4 of your 12 sessions you repaired the import, each time in the same order.",
      instructions: IMPORT, useSkills: [], newSkills: [{ id: "supplier-file", description: "What each supplier's price file looks like", text: "Halden uses a comma for decimals. Osterby sends two files.\n\nOpen the file and compare its first line with the last import." }], schedule: [{ every: "1d", check: "Compare the rows of last night's price import with the supplier's file." }] },
  ],
  existing: [{ id: "release-notes", name: "Release notes", does: "Writes what changed for customers.", jobs: "Jobs about the notes of a release.", useSkills: ["changelog"] },
    { id: "translations", name: "Translations", does: "Keeps the Swedish and German texts complete.", jobs: "Jobs that add or change a text.", useSkills: [] }],
  reason: "Two kinds of work come back in your sessions, and you do both by rules of your own.",
};

/** The teammate's computer: a home with a checkout, sessions, agents of their own and a Claude Code. slow: how long it reads
 *  one session, in ms. signedOut: Claude Code has no sign-in of its own, as for somebody who never used it in Terminal.
 *  Claude's sign-in server is a stand-in there, and so is the Keychain: a folder. */
export function teammateSide(o: { sessions?: Parameters<typeof inventPerson>[1]; studied?: object; slow?: number; own?: boolean; signedOut?: boolean } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "lm-bring-mate-"))), p = inventPerson(root, o.sessions ?? SESSIONS), bin = join(root, "bin");
  if (o.own !== false) inventOwnAgents(p);
  mkdirSync(bin);
  writeFileSync(join(bin, "answers.json"), JSON.stringify(o.studied ?? STUDIED));
  const claude = new FakeClaudeOAuth({ lifetimeMs: 8 * 3_600_000 }), keys = join(root, "keys"), logins = join(root, "logins");
  mkdirSync(keys);
  writeFileSync(join(bin, "claude"), `#!/usr/bin/env bun
import { appendFileSync, readdirSync, readFileSync } from "node:fs";
const args = process.argv.slice(2), say = (line) => console.log(JSON.stringify(line));
// LM asks for it when it reads how much a plan has left.
if (args[0] === "--version") { console.log("2.1.0 (Claude Code)"); process.exit(0); }
if (args.includes("--help")) { console.log("--json-schema --no-session-persistence --restricted"); process.exit(0); }
if (args[0] === "auth") { say(${o.signedOut ? "{ loggedIn: false }" : `{ loggedIn: true, email: "greta@example.invalid" }`}); process.exit(0); }
const fd = process.env.CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR, login = fd ? readFileSync(Number(fd), "utf8") : "";
const known = login ? await fetch(${JSON.stringify(claude.base + "/check")}, { headers: { authorization: "Bearer " + login } }) : undefined;
appendFileSync(${JSON.stringify(logins)}, JSON.stringify({ email: known?.ok ? (await known.json()).email : null, own: !login, seen: !!login && JSON.stringify([args, process.env]).includes(login), settings: process.env.CLAUDE_CONFIG_DIR ?? null }) + "\\n");
if (known ? !known.ok : ${!!o.signedOut}) { say({ type: "result", subtype: "success", is_error: true, result: login ? "Failed to authenticate. API Error: 401 Invalid authentication credentials " + login : "Not logged in · Please run /login" }); process.exit(1); }
const prompt = await Bun.stdin.text(), use = (name, input) => say({ type: "assistant", message: { content: [{ type: "tool_use", name, input }] } });
const study = JSON.parse(readFileSync(import.meta.dir + "/answers.json", "utf8"));
let answer = study;
if (prompt.includes("drafts.json")) {
  await Bun.sleep(${(o.slow ?? 0) * 6});
  const agent = study.agents[0];
  answer = { agents: [{ ...agent, instructions: agent.instructions + "\\n\\nAlso read the changelog before you start." }], remove: [], answer: "It reads the changelog first now." };
} else for (const f of readdirSync("sessions").filter((f) => /^\\d+\\.md$/.test(f)).slice(0, 7)) { use("Read", { file_path: "sessions/" + f }); await Bun.sleep(${o.slow ?? 0}); }
use("StructuredOutput", {});
await Bun.sleep(${o.slow ?? 0});
say({ type: "result", subtype: "success", structured_output: answer });
`);
  chmodSync(join(bin, "claude"), 0o755);
  // The launcher looks for Bun in the home it gets.
  const path = [bin, join(homedir(), ".bun/bin"), "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":"), commandFile = join(root, "lm-command.json");
  /** `lm` with the stand-ins, whichever `lm` it is: this checkout's, or the one in a built LM.app. */
  const standIn = (command: string) => {
    const file = join(root, "lm-stand-in");
    writeFileSync(file, `#!/bin/sh\n[ "$HOME" = "${p.home}" ] || exit 9\nexport BUN_OPTIONS='--preload ${join(import.meta.dir, "fakeProviderPreload.ts")}' LM_TEST_PROVIDER='${JSON.stringify({ keys, provider: claude.base })}'\nexec "${command}" "$@"\n`, { mode: 0o755 });
    return file;
  };
  writeFileSync(commandFile, JSON.stringify({ command: standIn(LAUNCHER), path }));
  return { root, ...p, bin, path, commandFile, standIn, claude, teams: join(root, "teams"), clean: () => { claude.stop(); rmSync(root, { recursive: true, force: true }); },
    /** How each run of Claude Code was signed in. */
    logins: () => (existsSync(logins) ? readFileSync(logins, "utf8") : "").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { email: string | null; own: boolean; seen: boolean; settings: string | null }),
    /** The person at Claude's page: they sign in as `email`. Returns what the page shows to paste, and where it sends the browser. */
    atClaude(url: string, email: string) {
      const u = new URL(url);
      u.searchParams.set("client_id", FAKE_CLIENT_ID);
      const { code, state, redirect, pasted } = claude.approve(u.href, email);
      return { pasted, back: redirect + "?code=" + code + "&state=" + state };
    } };
}

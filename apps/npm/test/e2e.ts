// Installs the packed npm package as a person would and uses it, in a new HOME with only Node.js, npm and
// what macOS has on the PATH: no Bun, Claude Code, Codex or checkout.
//
//   bun apps/npm/build.ts --test-update 0.2.1
//   bun apps/npm/test/e2e.ts apps/npm/out/loxomi-0.2.0.tgz apps/npm/out/loxomi-0.2.1.tgz
//
// With the second package it also updates while a host runs. The account is the fake Codex of apps/desktop's
// tests, so nothing signs in anywhere and nothing touches the Keychain. The browser is headless Chrome through
// playwright-core: LM_PLAYWRIGHT=<its folder>, else apps/desktop's. The remote access address is a scratch HTTPS
// front on loopback. Every process it starts lives in its own scratch folder; only those are ever stopped.
// Env: LM_E2E_SHOTS=<folder> for screenshots, LM_E2E_KEEP=1 to keep the scratch folder.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const [tarball, update] = process.argv.slice(2).map(p => resolve(p));
if (!tarball) throw new Error("Usage: bun apps/npm/test/e2e.ts <package.tgz> [<higher version.tgz>]");
const repo = resolve(import.meta.dir, "../../..");
const scratch = realpathSync(mkdtempSync("/tmp/lm-npm-e2e-"));
const home = join(scratch, "home"), tools = join(scratch, "tools"), prefix = join(home, ".npm-global"), shop = join(home, "projects", "shop");
for (const dir of [tools, prefix, shop]) mkdirSync(dir, { recursive: true });
writeFileSync(join(shop, "README.md"), "# shop\n");
writeFileSync(join(shop, "orders.csv"), "id,total\n1,20\n");

const found = (name: string) => { const p = Bun.which(name); if (!p) throw new Error(name + " is not on PATH"); return realpathSync(p); };
symlinkSync(found("node"), join(tools, "node"));
symlinkSync(found("npm"), join(tools, "npm"));
const freePort = () => { const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() }); const p = s.port!; s.stop(true); return p; };
const webPort = freePort(), relayPort = freePort(), cert = join(scratch, "cert.pem"), key = join(scratch, "key.pem");
const PATH = [tools, join(prefix, "bin"), join(home, ".local", "bin"), "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":");
const env = { HOME: home, USER: "dev", PATH, TMPDIR: scratch, LANG: "en_US.UTF-8", SHELL: "/bin/zsh", npm_config_prefix: prefix,
  LM_TEST_WEB_PORT: String(webPort), NODE_EXTRA_CA_CERTS: cert };

let passed = 0;
const pass = (text: string) => { passed++; console.log(`PASS ${text}`); };
async function run(cmd: string[], o: { cwd?: string; fails?: boolean; env?: Record<string, string> } = {}) {
  const p = Bun.spawn(cmd, { cwd: o.cwd ?? shop, env: { ...env, ...o.env }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  const text = (out + err).replace(/\x1b\[[0-9;]*m/g, "").trim();
  if (!o.fails && code !== 0) throw new Error(`${cmd.join(" ")} exited ${code}:\n${text}`);
  return { code, text, out };
}
const sh = (line: string, o: { fails?: boolean } = {}) => { console.log("  $ " + line.replaceAll(scratch, "")); return run(["/bin/zsh", "-fc", line], o); };
async function until<T>(what: string, check: () => T | Promise<T>, ms = 60_000): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  for (;;) { const v = await check(); if (v) return v as NonNullable<T>; if (Date.now() > end) throw new Error("timed out: " + what); await Bun.sleep(200); }
}
type Process = { pid: number; command: string };
const mine = (): Process[] => Bun.spawnSync(["/bin/ps", "-axww", "-o", "pid=,command="]).stdout.toString().split("\n")
  .map(l => /^\s*(\d+)\s+(.*)$/.exec(l)).filter(m => !!m).map(m => ({ pid: Number(m[1]), command: m[2]! }))
  .filter(p => p.command.includes(scratch) && p.pid !== process.pid && !p.command.includes("test/e2e.ts"));
const host = () => mine().find(p => p.command.includes("main.ts serve --agents"));
const web = () => mine().find(p => p.command.includes("/web/start.cjs"));
const versions = join(home, ".loxomi", "npm");
const idIn = (command: string) => new RegExp(versions + "/([0-9a-f]{12}-[0-9a-f]{12})/").exec(command)?.[1];
const installedId = () => JSON.parse(readFileSync(join(prefix, "lib/node_modules/loxomi/lm/bundle.json"), "utf8")) as { id: string; version: string };
/** What an update and an uninstall must leave as it is: accounts, project list and team files. */
const kept = () => Object.fromEntries((readdirSync(join(home, ".loxomi"), { recursive: true }) as string[])
  .filter(f => !f.startsWith("npm/") && /auth\.json$|web\/projects\.json$|factory\.json$/.test(f)).sort()
  .map(f => [f, createHash("sha256").update(readFileSync(join(home, ".loxomi", f))).digest("hex")]));

const playwright = process.env.LM_PLAYWRIGHT ?? join(repo, "apps/desktop/node_modules/playwright-core");
const { chromium } = await import(join(playwright, "index.js")) as typeof import("playwright-core");
const browser = await chromium.launch({ channel: "chrome", headless: true });
let front: ReturnType<typeof Bun.serve> | undefined;
try {
  // ------------------------------------------------------------------ install
  for (const tool of ["bun", "claude", "codex", "lm", "loxomi"]) assert.equal(Bun.which(tool, { PATH }), null, tool + " must not be on the PATH");
  const install = await sh(`npm install -g ${tarball} --no-fund --no-audit`);
  assert.doesNotMatch(install.text, /install script|postinstall/i);
  const root = join(prefix, "lib/node_modules/loxomi");
  const all = (readdirSync(root, { recursive: true }) as string[]);
  assert.deepEqual(all.filter(f => /@anthropic-ai\/claude-(agent-sdk|code)/.test(f)), []);
  const { dependencies } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const tree = JSON.parse((await run(["npm", "ls", "-g", "--all", "--json"])).out).dependencies.loxomi;
  assert.deepEqual(Object.keys(tree.dependencies), ["@oven/bun-darwin-aarch64"]);
  assert.deepEqual(Object.keys(dependencies), ["@oven/bun-darwin-aarch64"]);
  const kb = Number((await run(["/usr/bin/du", "-sk", root])).text.split("\t")[0]);
  const first = installedId();
  pass(`npm install -g with only Node.js ${(await run(["node", "-v"])).text} and npm ${(await run(["npm", "-v"])).text}: loxomi ${first.version}, one dependency (${Object.keys(dependencies)[0]}), no install script, no Agent SDK, ${(kb / 1024).toFixed(0)} MB on disk`);

  const before = (readdirSync(home, { recursive: true }) as string[]).sort();
  for (const line of ["lm --version", "lm -v", "loxomi --version"]) assert.equal((await sh(line)).text, first.version);
  assert.deepEqual((readdirSync(home, { recursive: true }) as string[]).sort(), before);
  pass("lm --version prints " + first.version + " and writes nothing, before LM has unpacked itself");

  for (const name of ["lm", "loxomi"]) assert.match((await sh(name + " --help")).text, /agents start/);
  assert.deepEqual(readdirSync(versions), [first.id]);
  assert.equal(realpathSync(join(versions, first.id, "node_modules/@secondaxis/core")), join(versions, first.id, "packages/core"));
  pass("lm and loxomi both run, from one copy in ~/.loxomi/npm/" + first.id);

  // ------------------------------------------------------------------ start, web app, account, reply
  const fixtures = join(repo, "apps/desktop/test/fixtures"), stub = join(scratch, "codex-stub");
  const built = Bun.spawnSync([process.execPath, "build", "--compile", join(fixtures, "codex-stub.ts"), "--outfile", stub], { stderr: "pipe" });
  assert.equal(built.exitCode, 0, built.stderr.toString());
  await run(["/bin/sh", join(fixtures, "installers/codex.sh")], { env: { LM_STUB_CODEX: stub, LM_STUB_SECONDS: "0" } });
  assert.match((await sh("lm agents start")).text, /agent host is running/);
  assert.equal(idIn(host()!.command), first.id);
  const startedAt = Date.now(), started = await sh("lm web start");
  assert.match(started.text, /ready on http:\/\/127\.0\.0\.1/);
  assert.equal(idIn(web()!.command), first.id);
  assert.match((await sh("lm web status")).text, /managed-running|ready/);
  pass(`lm agents start and lm web start, in ${((Date.now() - startedAt) / 1000).toFixed(1)} s for the web app`);

  const page = await browser.newPage({ viewport: { width: 1280, height: 860 } });
  const problems: string[] = [];
  page.on("pageerror", e => problems.push(e.message));
  const shot = async (name: string) => { if (process.env.LM_E2E_SHOTS) await page.screenshot({ path: join(process.env.LM_E2E_SHOTS, name + ".png") }); };
  const open = async () => { await page.goto(`http://127.0.0.1:${webPort}/`); await page.getByPlaceholder(/Message Orchestrator/).waitFor({ timeout: 60_000 }); };
  const ask = async (text: string, replies: number) => {
    await open();
    const box = page.getByPlaceholder(/Message Orchestrator/);
    await box.fill(text);
    await box.press("Enter");
    const reply = page.getByText(/Hello from the stub Codex account\. This project has: README\.md, orders\.csv\./);
    await until("reply " + replies, async () => await reply.count() >= replies, 45_000).catch(async e => { await shot("no-reply"); throw e; });
  };
  // A plain visit is not the owner's. `lm web open` signs a browser in, once per address.
  const locked = "To use LM in this browser, run lm web open in a terminal on this Mac.";
  await page.goto(`http://127.0.0.1:${webPort}/`);
  await page.getByText(locked).waitFor({ timeout: 60_000 });
  const address1 = (await sh("lm web open --print")).out.trim();
  assert.ok(new RegExp(`^http://127\\.0\\.0\\.1:${webPort}/#open=\\S+$`).test(address1), "lm web open --print prints the one-time address and nothing else");
  await page.goto("about:blank");
  await page.goto(address1);
  await page.getByPlaceholder(/Message Orchestrator/).waitFor({ timeout: 60_000 });
  assert.ok(!page.url().includes("open="), "the code stays in the address bar");
  const other = await browser.newContext(), second = await other.newPage();
  await second.goto(address1);
  await second.getByText(locked).waitFor({ timeout: 60_000 });
  await other.close();
  pass("a plain visit shows how to open the web app; lm web open --print signs one browser in, and its address works once");

  await open();
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByRole("tab", { name: "Accounts" }).click();
  await page.getByRole("button", { name: /Connect a Codex account/ }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Label").fill("dev-plus");
  await dialog.getByRole("button", { name: "Get sign-in code" }).click();
  await dialog.getByText("ABCD-EFGHJ").waitFor({ timeout: 30_000 }).catch(async e => { console.log("  the dialog says: " + await dialog.innerText()); throw e; });
  writeFileSync(join(home, "approve-stub-login"), "");
  await page.getByText("Connected dev-plus.").waitFor({ timeout: 30_000 });
  await shot("account");
  await ask("What is in this project?", 1);
  await shot("reply");
  assert.deepEqual(problems, []);
  pass("in the web app: the (stub) Codex account connects and the orchestrator answers from the project's folder");
  // A team made before any account takes the first account's models, once.
  await until("the team's models to settle", () => !(readdirSync(join(home, ".loxomi", "agents"), { recursive: true }) as string[]).some(f => f.endsWith("pending-models.json")));

  // ------------------------------------------------------------------ remote access on this machine
  await run(["/usr/bin/openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost", "-keyout", key, "-out", cert]);
  front = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, tls: { cert: readFileSync(cert, "utf8"), key: readFileSync(key, "utf8") }, fetch: async req => {
    const u = new URL(req.url), headers = new Headers(req.headers);
    headers.delete("upgrade"); headers.delete("connection");
    return fetch(`http://127.0.0.1:${relayPort}${u.pathname}${u.search}`, { method: req.method, headers, redirect: "manual", signal: req.signal, decompress: false,
      ...(["GET", "HEAD"].includes(req.method) ? {} : { body: await req.arrayBuffer() }) } as RequestInit).catch(() => new Response("bad gateway", { status: 502 }));
  } });
  const address = `https://localhost:${front.port}`;
  const remote = await sh(`lm remote local start --url ${address} --port ${relayPort} --google-client-id 1234567890-fixture.apps.googleusercontent.com --owner owner@example.com`);
  assert.equal(remote.text.match(/^ {2}ok /gm)?.length, 8, remote.text);
  const get = async (path: string) => { const r = await fetch(address + path, { tls: { ca: readFileSync(cert, "utf8") } } as RequestInit); return { status: r.status, body: Buffer.from(await r.arrayBuffer()) }; };
  assert.equal((await get("/")).status, 200);
  assert.ok((await get("/app.js")).body.equals(readFileSync(join(versions, first.id, "packages/remote/prebuilt/app.js"))), "the relay serves the package's own page");
  assert.match((await sh("lm remote local status")).text, /the relay answers there/);
  await sh("lm remote local stop");
  await until("the relay to stop", async () => await fetch(`http://127.0.0.1:${relayPort}/healthz`).then(() => false, () => true));
  await until("the connector to stop", () => !mine().some(p => /remote(Relay|Connector)Child/.test(p.command)));
  pass("lm remote local start brings the relay and its page up, all 8 checks through the public address pass, and stop ends both processes");

  // ------------------------------------------------------------------ update while the host runs
  if (update) {
    const before = host()!, oldWeb = web()!, data = kept();
    assert.ok(Object.keys(data).length >= 2, "accounts and team files: " + Object.keys(data).join(", "));
    await sh(`npm install -g ${update} --no-fund --no-audit`);
    const next = installedId();
    assert.notEqual(next.id, first.id);
    await sh("lm agents list");
    assert.deepEqual(readdirSync(versions).sort(), [first.id, next.id].sort());
    assert.equal(host()?.pid, before.pid);
    await ask("And now?", 2);
    assert.equal(host()?.pid, before.pid);
    pass(`npm updated ${first.version} to ${next.version} while the host ran: same host process, and it answers a new message from its own copy`);

    assert.match((await sh("lm web start")).text, /another installed version of LM/);
    assert.equal(web()?.pid, oldWeb.pid);
    await sh("lm web restart");
    assert.equal(idIn(web()!.command), next.id);
    await sh("lm agents stop && lm agents start");
    assert.equal(idIn(host()!.command), next.id);
    await ask("Still there?", 3);
    assert.deepEqual(kept(), data);
    pass("lm web restart and lm agents stop && start move both to the new version; the browser is still signed in; the conversation, account and team are unchanged");
  }

  // ------------------------------------------------------------------ uninstall
  const data = kept();
  await sh("lm agents stop");
  await sh("lm web stop");
  await sh("npm uninstall -g loxomi");
  assert.equal(Bun.which("lm", { PATH }), null);
  assert.equal(Bun.which("loxomi", { PATH }), null);
  assert.deepEqual(readdirSync(join(prefix, "lib/node_modules")), []);
  await sh("rm -rf ~/.loxomi/npm");
  assert.deepEqual(kept(), data);
  await until("every process to end", () => mine().length === 0, 20_000);
  pass("npm uninstall removes both commands and the package; ~/.loxomi keeps the data; no process is left");
  console.log(`\n${passed} passed`);
} catch (e) {
  for (const log of existsSync(join(home, ".loxomi", "logs")) ? readdirSync(join(home, ".loxomi", "logs")) : [])
    console.error(`--- ${log}\n${readFileSync(join(home, ".loxomi", "logs", log), "utf8").split("\n").slice(-15).join("\n")}`);
  throw e;
} finally {
  await browser.close().catch(() => {});
  front?.stop(true);
  for (const p of mine()) try { process.kill(p.pid, "SIGTERM"); } catch { /* gone */ }
  await Bun.sleep(500);
  for (const p of mine()) try { process.kill(p.pid, "SIGKILL"); } catch { /* gone */ }
  if (process.env.LM_E2E_KEEP) console.log("kept " + scratch);
  else rmSync(scratch, { recursive: true, force: true });
}

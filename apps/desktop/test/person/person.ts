// Use LM like a person: a separate LM.app that an agent sees only as pictures, and in which it can only click and type.
//
//   bun apps/desktop/test/person/person.ts start new owner [--commit=<commit>] [--app=<LM.app>]
//   bun apps/desktop/test/person/person.ts stop <folder> ...
//
// new: somebody who has just installed LM. No Claude Code, Codex, Git or account, and one small project in ~/projects/shop.
// owner: the owner of a busy project, Atlas: the scripted project of the iPhone app's tests, with teammates. LM hasn't seen
//   their second project yet, ~/projects/shop-website. It has Git, and there the stand-in for Codex works.
// --commit: this version of LM. Without it, the newest dev. --app: a finished LM.app instead of building one.
//
// docs/TESTING.md, "Use LM like a person", says what a person's copy can't show. No model is used, and there is no internet.
// Everything of a run is in one folder. Each program writes its number down there, and only those programs are ended, with
// what they started. A second program watches the run: it ends what broke off halfway, and what nobody stops within two hours.
import { appendFileSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, closeSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { basename, join, resolve } from "node:path";
import { busy } from "../../../../packages/cli/test/room";

export type Kind = "new" | "owner";
/** What driver.ts has to know. code: what OpenAI's page expects. approve: the file that finishes that sign-in. */
export type Mac = { key: string; exe: string; env: Record<string, string>; code: string; approve: string; signin?: string };
type Run = { starter: number; since: number; watcher?: number; until: number; ready?: boolean };

const PLACE = "/private/tmp/lm-person-", HOURS = 2, SYSTEM = "/usr/bin:/bin:/usr/sbin:/sbin";
/** LM's kill in an agent's shell ends only programs with that shell's mark. Nothing else of the agent's environment goes along. */
const MARK: Record<string, string> = process.env.LOXOMI_SHELL ? { LOXOMI_SHELL: process.env.LOXOMI_SHELL } : {};
const here = import.meta.dir, desktop = resolve(here, "../.."), repo = resolve(desktop, "../..");
const sleep = Bun.sleep, appId = (folder: string) => "ai.secondaxis.lm.person." + folder.slice(PLACE.length);

// ---------------------------------------------------------------- the programs of a run

type Row = { pid: number; parent: number; born: number; program: string };
function rows(): Map<number, Row> {
  // On a busy Mac, Bun now and then hands over nothing of what ps wrote (task 1239).
  for (let again = 0; again < 6; again++) {
    const all = Bun.spawnSync(["/bin/ps", "-axww", "-o", "pid=,ppid=,lstart=,comm="], { env: { LC_ALL: "C", TZ: "UTC" }, stderr: "ignore" }).stdout.toString().split("\n")
      .map(l => /^\s*(\d+)\s+(\d+)\s+(\w+ \w+ +\d+ [\d:]+ \d+)\s+(.*)$/.exec(l)).filter(m => !!m)
      .map(m => ({ pid: Number(m[1]), parent: Number(m[2]), born: Date.parse(m[3] + " UTC"), program: m[4]! }));
    if (all.some(r => r.pid === process.pid)) return new Map(all.map(r => [r.pid, r]));
  }
  throw new Error("ps gave no list of the running programs.");
}
const note = (folder: string, pid: number) => appendFileSync(join(folder, "pids.log"), pid + " " + Date.now() + "\n");
/** The programs of this run that still run: those that wrote their number down, those that lie in its folder, and what they
 *  started. A number whose program began after it was written down belongs to something else by now. */
export function running(folder: string): number[] {
  const all = rows(), log = join(folder, "pids.log"), found = new Set<number>(), run = runOf(folder);
  const add = (pid: number, at: number) => { if (pid && all.get(pid) && all.get(pid)!.born <= at) found.add(pid); };
  for (const line of existsSync(log) ? readFileSync(log, "utf8").split("\n") : []) { const [pid, at] = line.split(" ").map(Number); add(pid!, at!); }
  if (run && !run.ready) add(run.starter, run.since);
  for (const r of all.values()) if (r.program.startsWith(folder + "/")) found.add(r.pid);
  found.delete(process.pid);
  for (let size = 0; size !== found.size;) { size = found.size; for (const r of all.values()) if (found.has(r.parent)) found.add(r.pid); }
  found.delete(process.pid);
  return [...found];
}
const runOf = (folder: string): Run | undefined => { try { return JSON.parse(readFileSync(join(folder, "run.json"), "utf8")); } catch { return undefined; } };
function save(folder: string, run: Run) { const file = join(folder, "run.json"); writeFileSync(file + ".new", JSON.stringify(run)); renameSync(file + ".new", file); }

/** Ends a run and removes its folder. Returns what is left of it: nothing, as a rule. */
export async function stop(folder: string): Promise<string[]> {
  if (!new RegExp(`^${PLACE}\\w{6}$`).test(folder)) throw new Error("Not the folder of a run: " + folder);
  if (!existsSync(folder)) return [];
  let left: number[] | undefined, quiet = 0;
  // A program may have started one more just before it ended, so this looks until nothing new comes.
  for (const end = Date.now() + 20_000; quiet < 3 && Date.now() < end; await sleep(150)) {
    try { left = running(folder); } catch { continue; }
    quiet = left.length ? 0 : quiet + 1;
    for (const pid of left) try { process.kill(pid, "SIGKILL"); } catch { /* It ended by itself. */ }
  }
  if (quiet < 3) return [folder, ...(left ?? []).map(pid => "program " + pid)];
  // The one thing that macOS keeps outside the folder, whatever HOME says: the app's settings, under this run's own name.
  const settings = join("/Users", userInfo().username, "Library/Preferences", appId(folder) + ".plist"); // Bun's homedir goes by HOME.
  Bun.spawnSync(["/usr/bin/defaults", "delete", appId(folder)], { stderr: "ignore" });
  rmSync(settings, { force: true });
  for (let again = 0; again < 5 && existsSync(folder); again++) { rmSync(folder, { recursive: true, force: true }); if (existsSync(folder)) await sleep(500); }
  return [folder, settings].filter(existsSync);
}
/** Runs that nobody watches any more, for example after the Mac went off. */
async function sweep() {
  for (const name of readdirSync("/private/tmp")) {
    const folder = "/private/tmp/" + name;
    if (!folder.startsWith(PLACE)) continue;
    const run = runOf(folder);
    if (!run || running(folder).includes(run.watcher ?? run.starter)) continue;
    console.log("An earlier run was left over: " + folder + ((await stop(folder)).length ? ". It couldn't be removed." : ". It is gone now."));
  }
}
async function watch(folder: string) {
  for (; existsSync(folder); await sleep(2000)) {
    const run = runOf(folder);
    try { if (run && Date.now() < run.until && (run.ready || running(folder).includes(run.starter))) continue; } catch { continue; }
    await stop(folder);
  }
}
/** Starts a program that has no parent and only this environment. It outlives this command. */
async function apart(folder: string, log: string, cwd: string, env: Record<string, string>, ...cmd: string[]) {
  const sh = Bun.spawn(["/bin/sh", "-c", 'log=$1; shift; "$@" </dev/null >>"$log" 2>&1 & echo $!', "sh", join(folder, "logs", log), ...cmd], { cwd, env: { ...env, ...MARK }, stdin: "ignore", stderr: "ignore", detached: true });
  const pid = Number((await new Response(sh.stdout).text()).trim());
  note(folder, pid);
  return pid;
}
/** A new folder with its watcher. From here on, nothing of the run can be left behind. */
export async function begin(): Promise<string> {
  const folder = mkdtempSync(PLACE);
  const run: Run = { starter: process.pid, since: Date.now(), until: Date.now() + HOURS * 3600_000 };
  save(folder, run);
  for (const dir of ["logs", "tmp", "pictures", "home"]) mkdirSync(join(folder, dir), { mode: 0o700 });
  save(folder, { ...run, watcher: await apart(folder, "watch.log", "/", { PATH: SYSTEM }, process.execPath, import.meta.path, "watch", folder) });
  return folder;
}

// ---------------------------------------------------------------- what a run needs

async function sh(folder: string, cwd: string, ...cmd: string[]) {
  const log = join(folder, "logs", "start.log"), fd = openSync(log, "a");
  const child = Bun.spawn(cmd, { cwd, env: { ...process.env, TMPDIR: join(folder, "tmp") }, stdin: "ignore", stdout: fd, stderr: fd });
  closeSync(fd);
  note(folder, child.pid);
  if (await child.exited) throw new Error(cmd.slice(0, 4).join(" ") + " failed:\n" + readFileSync(log, "utf8").split("\n").slice(-15).join("\n"));
}
const text = (...cmd: string[]) => { const r = Bun.spawnSync(cmd, { cwd: repo }); if (r.exitCode) throw new Error(cmd.slice(0, 4).join(" ") + " failed: " + r.stderr); return r.stdout.toString().trim(); };
/** A copy of that commit in the run's folder. The repository keeps no trace of it, as it would of a worktree. */
async function checkout(folder: string, name: string, commit: string) {
  const dir = join(folder, name);
  await sh(folder, folder, "git", "clone", "-q", "--shared", "--no-checkout", text("git", "rev-parse", "--path-format=absolute", "--git-common-dir"), dir);
  await sh(folder, dir, "git", "-c", "advice.detachedHead=false", "checkout", "-q", "--detach", commit);
  return dir;
}
async function build(folder: string, commit: string) {
  const dir = await checkout(folder, "build", commit), app = join(dir, "apps/desktop");
  await Promise.all([
    sh(folder, dir, process.execPath, "install", "--frozen-lockfile"),
    sh(folder, app, "npm", "ci", "--no-audit", "--no-fund", "--prefer-offline"),
    sh(folder, join(dir, "apps/factory-ui"), "npm", "ci", "--workspaces=false", "--no-audit", "--no-fund", "--prefer-offline"),
  ]);
  await sh(folder, app, process.execPath, "scripts/build.ts", "--release", "--no-dmg");
  return join(app, "out", `LM-darwin-${process.arch}`, "LM.app");
}
const plist = (app: string, ...args: string[]) => text("/usr/bin/plutil", ...args, join(app, "Contents/Info.plist"));
/** The run's own copy of the app. It has no icon in the Dock and a name of its own for macOS, and its hosts load guard.ts.
 *  An error that LM.app doesn't catch ends it with a line in logs/app.log. Electron would open a window for it on this Mac. */
async function ownApp(folder: string, from: string) {
  const app = join(folder, "LM.app"), lm = join(app, "Contents/Resources/lm/packages/cli/src/main.ts"), shell = join(app, "Contents/Resources/app/dist/main.js");
  await sh(folder, folder, "/usr/bin/ditto", "--noqtn", from, app);
  plist(app, "-replace", "LSUIElement", "-bool", "true");
  plist(app, "-replace", "CFBundleIdentifier", "-string", appId(folder));
  writeFileSync(shell, 'process.on("uncaughtException", e => { console.error("LM.app ended by an error:", e); process.exit(1); });\n' + readFileSync(shell, "utf8"));
  // An LM.app out of another run has that run's guard in it.
  if (existsSync(lm)) writeFileSync(lm, readFileSync(lm, "utf8").replace(/^(#!.*\n)?(import "[^"\n]*\/guard\.js";\n)?/, (_, first = "") => first + `import ${JSON.stringify(join(folder, "guard.js"))};\n`));
  await sh(folder, folder, "/usr/bin/codesign", "--force", "--sign", "-", app);
  return join(app, "Contents/MacOS", plist(app, "-extract", "CFBundleExecutable", "raw", "-o", "-"));
}
async function bundle(entry: string, out: string, o: Partial<Parameters<typeof Bun.build>[0]>) {
  const r = await Bun.build({ entrypoints: [join(here, entry)], format: "esm", ...o } as Parameters<typeof Bun.build>[0]);
  if (!r.success) throw new AggregateError(r.logs, "Couldn't bundle " + entry);
  writeFileSync(out, await r.outputs[0]!.text());
}
/** LM.app takes only ports below 65000, and its usual one, which may be the owner's, for any other. */
function freePort(): number { const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() }), p = s.port!; s.stop(true); return p < 65_000 ? p : freePort(); }
async function until(what: string, done: () => unknown, folder: string, log: string, pid: number) {
  for (const end = Date.now() + 90_000; !await done(); await sleep(200))
    if (Date.now() > end || !rows().has(pid)) throw new Error(what + " didn't start.\n" + (existsSync(join(folder, "logs", log)) ? readFileSync(join(folder, "logs", log), "utf8").slice(-1500) : ""));
}

const SHOP = {
  "README.md": "# Shop\n\nThe website of a small shop for candles and soap.\n\n- `index.html` is the whole page\n- `prices.csv` is the price list. The prices on the page are typed by hand, so they must match this list.\n",
  "index.html": `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Wick and Lather</title></head>
<body>
<h1>Wick and Lather</h1>
<ul>
  <li>Beeswax candle, $12</li>
  <li>Lavender soap, $6</li>
  <li>Cedar candle, $14</li>
</ul>
<p>Open Tuesday to Saturday, 10 AM to 6 PM</p>
</body></html>
`,
  "prices.csv": "item,price\nBeeswax candle,12\nLavender soap,7\nCedar candle,14\n",
};

/** The same shop as a repository with a few commits, in which the stand-in for Codex asks before it commits (codex-person.ts). */
export function shopWebsite(home: string) {
  const dir = join(home, "projects/shop-website"), commits: [message: string, days: number, files: Record<string, string>][] = [
    ["The first page", 40, { "README.md": "# Shop\n", "index.html": SHOP["index.html"].replace(/  <li>Cedar.*\n/, "") }],
    ["Add the price list", 21, { "README.md": SHOP["README.md"], "prices.csv": SHOP["prices.csv"].replace(/Cedar.*\n/, "") }],
    ["Add the cedar candle", 6, SHOP],
  ];
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(home, ".gitconfig"), "[user]\n\tname = Sam\n\temail = sam@example.com\n");
  const git = (days: number, ...args: string[]) => {
    const date = new Date(Date.now() - days * 24 * 3600_000).toISOString();
    const r = Bun.spawnSync(["/usr/bin/git", ...args], { cwd: dir, env: { HOME: home, PATH: SYSTEM, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } });
    if (r.exitCode) throw new Error("git " + args[0] + " failed: " + r.stderr);
  };
  git(0, "init", "-q", "-b", "main");
  for (const [message, days, files] of commits) {
    for (const [name, content] of Object.entries(files)) writeFileSync(join(dir, name), content);
    git(days, "add", "."); git(days, "commit", "-qm", message);
  }
}

/** Starts one person's copy with a finished LM.app. commit: the version of the scripted project and of LM's README. */
export async function start(folder: string, kind: Kind, from: string, commit: string) {
  const home = join(folder, "home"), bin = join(home, ".local/bin"), at = (name: string) => join(folder, name);
  await bundle("guard.ts", at("guard.js"), { target: "bun", define: { PERSON_FOLDER: JSON.stringify(folder) } });
  mkdirSync(at("driver"));
  const playwright = join(desktop, "node_modules/playwright-core"), { devDependencies } = JSON.parse(readFileSync(join(desktop, "package.json"), "utf8"));
  if (existsSync(playwright)) cpSync(playwright, at("driver/node_modules/playwright-core"), { recursive: true });
  else await sh(folder, at("driver"), "npm", "install", "--no-save", "--no-audit", "--no-fund", "--prefer-offline", "--prefix", at("driver"), "playwright-core@" + devDependencies["playwright-core"]);
  await bundle("driver.ts", at("driver/driver.mjs"), { target: "node", external: ["playwright-core"] });
  cpSync(join(desktop, "test/fixtures/installers"), at("installers"), { recursive: true });
  await sh(folder, folder, process.execPath, "build", "--compile", "--define", "process.env.LM_PERSON_HOME=" + JSON.stringify(home), join(here, "codex-person.ts"), "--outfile", at("codex"));
  // ssh reads the real user's settings and keys, whatever HOME says. Here it finds no computer at all.
  writeFileSync(at("ssh_config"), `Host *\n  Hostname %h.invalid\n  IdentityAgent none\n  IdentityFile none\n  UserKnownHostsFile ${at("known_hosts")}\n`);
  const env: Record<string, string> = {
    ...MARK, HOME: home, CFFIXED_USER_HOME: home, PATH: SYSTEM, TMPDIR: at("tmp"), LANG: "en_US.UTF-8", SHELL: "/bin/zsh",
    LM_DESKTOP_TEST: "1", LM_DESKTOP_TEST_ASKS: "1", LM_DESKTOP_PORT: String(freePort()), LM_DESKTOP_HOST_ARGS: "--local-only", LM_DESKTOP_TOOL_PATH: bin + ":" + SYSTEM,
    LM_DESKTOP_INSTALLERS: at("installers"), LM_STUB_CODEX: at("codex"), LM_SSH_CONFIG: at("ssh_config"),
  };
  const mac: Mac = { key: crypto.randomUUID() + crypto.randomUUID(), exe: await ownApp(folder, from), env, code: "ABCD-EFGHJ", approve: at("signed-in") };

  if (kind === "new") {
    env.DEVELOPER_DIR = at("developer"); // Apple's developer tools are missing until the installer makes this folder.
    mkdirSync(join(home, "projects/shop"), { recursive: true });
    for (const [name, content] of Object.entries(SHOP)) writeFileSync(join(home, "projects/shop", name), content);
  } else {
    mkdirSync(bin, { recursive: true });
    copyFileSync(at("codex"), join(bin, "codex"));
    mac.signin = await busyProject(folder, commit);
    shopWebsite(home);
    mkdirSync(join(home, ".codex"), { recursive: true, mode: 0o700 });
    writeFileSync(join(home, ".codex/auth.json"), '{"stub":true,"email":"sam@example.com"}\n', { mode: 0o600 });
    // LM knows the project already, as it does after two weeks.
    const data = join(home, "Library/Application Support/LM");
    mkdirSync(data, { recursive: true, mode: 0o700 });
    writeFileSync(join(data, "settings.json"), JSON.stringify({ version: 1 }), { mode: 0o600 });
    writeFileSync(join(data, "projects.json"), JSON.stringify({ version: 1, projects: [{ path: join(home, "projects/Atlas"), openedAt: Date.now() - 26 * 3600_000 }] }), { mode: 0o600 });
  }
  writeFileSync(at("mac.json"), JSON.stringify(mac), { mode: 0o600 });
  const node = Bun.which("node");
  if (!node) throw new Error("Node.js is missing. Playwright needs it.");
  const driver = await apart(folder, "driver.log", folder, { PATH: SYSTEM, HOME: home, TMPDIR: at("tmp") }, node, at("driver/driver.mjs"), folder);
  await until("LM.app", () => existsSync(at("mac")), folder, "driver.log", driver);
  writeFileSync(at("README.md"), text("git", "show", commit + ":README.md"));
  writeFileSync(at("brief.md"), readFileSync(join(here, `brief-${kind}.md`), "utf8").replaceAll("{{mac}}", at("mac")).replaceAll("{{readme}}", at("README.md")));
}
/** The scripted project of the iPhone app's tests, with every kind of task, two teammates and a full message board. */
async function busyProject(folder: string, commit: string) {
  const src = await checkout(folder, "src", commit), home = join(folder, "home"), port = freePort(), signin = freePort();
  await sh(folder, src, process.execPath, "install", "--frozen-lockfile");
  const project = await apart(folder, "project.log", home, { HOME: home, PATH: SYSTEM, TMPDIR: join(folder, "tmp"), LANG: "en_US.UTF-8" }, process.execPath, "--no-env-file", "--preload", join(folder, "guard.js"),
    join(src, "apps/ios/TestSupport/test-host.ts"), "--port", String(port), "--signin-port", String(signin), "--project", "Atlas", "--tickets", "--teammates", "--workers", "14");
  const file = join(home, "lm-test-host-Atlas.json");
  await until("The busy project", () => existsSync(file), folder, "project.log", project);
  const { base, token, factory } = JSON.parse(readFileSync(file, "utf8")) as { base: string; token: string; factory: string };
  rmSync(file);
  const http = async (path: string, body?: object) => {
    const r = await fetch(base + path, { headers: { authorization: "Bearer " + token, "content-type": "application/json" }, ...(body ? { method: "POST", body: JSON.stringify(body) } : {}) });
    if (!r.ok) throw new Error(path + ": " + r.status + " " + await r.text());
    return r.json() as Promise<any>;
  };
  // Older versions have nothing that fills the message board. There it stays empty.
  if (!existsSync(join(src, "apps/ios/TestSupport/test-board.ts"))) return `http://127.0.0.1:${signin}/signin`;
  const orchestrator = (await http("/agents")).find((a: { name: string }) => a.name === "orchestrator").agentId;
  await http("/session/" + orchestrator + "/message", { text: "Fill the board" });
  await until("The message board", async () => (await http(`/factories/${factory}/board`)).posts.length > 5, folder, "project.log", project);
  return `http://127.0.0.1:${signin}/signin`;
}

// ---------------------------------------------------------------- the command

const option = (name: string) => process.argv.find(a => a.startsWith("--" + name + "="))?.slice(name.length + 3);
const usage = () => { console.error(readFileSync(import.meta.path, "utf8").split("\n").slice(2, 10).map(l => l.slice(3)).join("\n")); process.exit(2); };

async function main() {
  const [command, ...names] = process.argv.slice(2).filter(a => !a.startsWith("--"));
  if (command === "watch") return watch(names[0]!);
  if (command === "stop" && names.length) {
    for (const name of names) {
      const folder = resolve(name).replace(/^\/tmp\//, "/private/tmp/"), left = await stop(folder);
      console.log(left.length ? "Still there: " + left.join(", ") : "Ended, nothing is left of " + folder);
      if (left.length) process.exitCode = 1;
    }
    return;
  }
  if (command !== "start" || !names.length || names.some(n => n !== "new" && n !== "owner")) usage();
  await sweep();
  const why = busy({ load: 2, memory: 40, charge: 30 });
  if (why) { console.error(why + " Nothing was started."); process.exit(2); }
  const began = Date.now(), folders: string[] = [], given = option("app") && resolve(option("app")!);
  try {
    let commit: string;
    if (given) commit = JSON.parse(readFileSync(join(given, "Contents/Resources/app/build-info.json"), "utf8")).commit.replace(/-dirty$/, "");
    else {
      if (!option("commit")) text("git", "fetch", "-q", "origin", "dev");
      commit = text("git", "rev-parse", "--verify", (option("commit") ?? "origin/dev") + "^{commit}");
    }
    for (const _ of names) folders.push(await begin());
    const app = given || await build(folders[0]!, commit);
    if (!given) console.log(`LM.app of ${commit.slice(0, 8)} is built (${Math.round((Date.now() - began) / 1000)} s).`);
    for (const [i, folder] of folders.entries()) await start(folder, names[i] as Kind, app, commit);
    rmSync(join(folders[0]!, "build"), { recursive: true, force: true });
    for (const folder of folders) save(folder, { ...runOf(folder)!, ready: true }); // From here on they live without this command.
    for (const [i, folder] of folders.entries()) console.log(`
${names[i] === "new" ? "A new person" : "The owner of a busy project"}, LM ${commit.slice(0, 8)}
  Command:  ${join(folder, "mac")}
  Folder:   ${folder}
  Brief:    ${join(folder, "brief.md")}`);
    console.log(`
Started in ${Math.round((Date.now() - began) / 1000)} s. ${folders.length > 1 ? "Both end by themselves" : "It ends by itself"} at ${new Date(runOf(folders[0]!)!.until).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}. To end ${folders.length > 1 ? "them" : "it"} now:
  bun ${join(here, basename(import.meta.path))} stop ${folders.join(" ")}`);
  } catch (e) {
    console.error((e as Error).message);
    for (const folder of folders) { const left = await stop(folder); if (left.length) console.error("Still there: " + left.join(", ")); }
    process.exit(1);
  }
}
if (import.meta.main) { await main(); process.exit(); }

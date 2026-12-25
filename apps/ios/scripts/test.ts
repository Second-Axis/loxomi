#!/usr/bin/env bun
// Runs the iPhone app's tests, all of them or a part, on a simulator of its own, and ends exactly what it started.
//
//   bun apps/ios/scripts/test.ts                           every test: on an iPhone 17, then the folding tests on an iPhone Duo
//   bun apps/ios/scripts/test.ts ChatLinkUITests           a class, or one test: ChatLinkUITests/testATaskLinkOpensItsCard
//   bun apps/ios/scripts/test.ts unit                      the unit tests
//     --device "iPad Pro 11-inch (M5)"                     on this device instead; repeat the option for several
//     --repeat 5                                           that many times, each time with fresh hosts
//     --dark                                               in dark mode
//   bun apps/ios/scripts/test.ts --list                    the groups and their tests; starts nothing
//   bun apps/ios/scripts/test.ts --hosts [part]            starts each group's hosts and checks them, without a simulator
//
// The UI tests come in groups, because they need different hosts (GROUPS below). Every group gets fresh ones, each with a
// throwaway HOME, and no provider, Google service or deployed relay is contacted. A new test runs with a plain host and
// relay until a group names it. The run fails when a test fails, doesn't run, or skips itself without a reason in EXPECTED.
//
// One run at a time on this Mac. A simulator starts only when no other one runs, the Mac is on power, 40% of the memory is free
// and the load is under 28; until then the command waits and says for what. The Mac stays awake during a run, and a run in which
// it slept all the same fails. A second process ends everything when this one ends, however it
// ends. Results, logs and screenshots: apps/ios/build/tests/<time>.
import { existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { loadavg, userInfo } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

const IOS = resolve(import.meta.dir, ".."), ROOT = resolve(IOS, "../.."), SUPPORT = join(IOS, "TestSupport");
const LOCK = "/tmp/lm-ios-tests.lock";
const MIN_FREE = 40, MAX_LOAD = 28;
/** LM from before the message board and before it kept images, with the first test host that says which images it got. */
const OLD_LM = "0281398c", OLD_TEST_HOST = "578c718d";
type Env = Record<string, string>;

// ---------------------------------------------------------------------------------------------- what to run, and with what

interface Group {
  name: string;
  /** Classes, or single tests, which then run only in the groups that name them. */
  tests: string[];
  /** Needs the simulator of a phone with two screens. */
  folding?: true;
  /** Every test gets hosts of its own. */
  each?: true;
  /** Needs the photos of test-photos.swift in the simulator's library. */
  photos?: true;
  /** Starts the hosts and gives the variables of the tests, without TEST_RUNNER_. */
  hosts(h: Hosts): Promise<Env>;
}
const direct = (host: Host): Env => ({ LM_HOST_URL: host.base, LM_HOST_TOKEN: host.token });
const away = (relay: Relay): Env => ({ LM_RELAY_PAGE: relay.page, LM_RELAY_TOKEN: relay.idToken });

/** A plain host, and a relay with a host of its own: an answer from the direct test can't count for the one through the relay. */
async function plain(h: Hosts) {
  const [near, far] = await Promise.all([h.host("direct"), h.host("away").then((host) => h.relay(host))]);
  return { ...direct(near), ...away(far) };
}

/** An owner and two teammates. */
async function team(h: Hosts) {
  const host = await h.host("team", ["--teammates"]), relay = await h.relay(host, ["--teammates"]);
  return { ...direct(host), ...away(relay), LM_TEAMMATE_TOKEN: relay.teammates["kabir.singh"]! };
}

const GROUPS: Group[] = [
  { name: "owner", tests: ["OwnerFlowUITests"], async hosts(h) {
    const [near, far] = await Promise.all([h.host("direct"), Promise.all([h.host("away"), h.sshMachine()]).then(async ([host, machine]) => {
      await machine.addTo(host);
      return h.relay(host, [], { LM_SSH_CONFIG: machine.config });
    })]);
    return { ...direct(near), ...away(far), LM_SSH_MACHINE: "lm-test", LM_SSH_PROJECT: "demo" };
  } },
  { name: "tickets", tests: ["OwnerFlowUITests/testATaskSaysWhatTheOwnerHasToDo"],
    hosts: async (h) => ({ ...direct(await h.host("tickets", ["--tickets"])), LM_TICKETS: "1" }) },
  { name: "a teammate's message", tests: ["OwnerFlowUITests/testTeammatesMessageShowsTheirName"], async hosts(h) {
    const host = await h.host("team", ["--teammates"]), relay = await h.relay(host, ["--teammates"]);
    const lead = await host.agent("backend-lead");
    await relay.op(relay.teammates["kabir.singh"]!, { op: "send", session: lead.agentId, text: "Hello from a teammate", requestKey: "hello" });
    return { ...direct(host), LM_TEAMMATE: "Kabir Singh", LM_TEAMMATE_TEXT: "Hello from a teammate" };
  } },
  { name: "the Mac slept", tests: ["OwnerFlowUITests/testTheQueueSaysWhenTheMacSlept"],
    hosts: async (h) => ({ ...direct(await h.host("slept", ["--slept"])), LM_SLEPT: "1" }) },
  { name: "team", tests: ["TeamUITests", "TeammatesUITests"], each: true, hosts: team },
  { name: "reports", tests: ["ReportsUITests"], each: true, hosts: async (h) => direct(await h.host("direct")) },
  { name: "accounts, sign-in, Markdown", tests: ["AccountsUITests", "SigninUITests", "MarkdownUITests"], async hosts(h) {
    // The sign-in page belongs to one host, so both ways lead to that one.
    const host = await h.host("direct");
    return { ...direct(host), ...away(await h.relay(host)), LM_SIGNIN_PAGE: host.signinPage };
  } },
  { name: "images", tests: ["ImagesUITests"], photos: true, hosts: plain },
  { name: "images: lost, from the desktop, camera", photos: true,
    tests: ["AFailedUploadIsSentOnce", "AnImageFromTheDesktopShows", "TheCameraOpensAndCloses"].map((t) => "ImagesUITests/test" + t), async hosts(h) {
      const host = await h.host("direct"), text = "From the desktop " + Math.floor(1000 + Math.random() * 9000);
      const image = readFileSync(join(await h.photos(), "screenshot.png")).toString("base64");
      await host.http("POST", "/session/" + (await host.agent("orchestrator")).agentId + "/images", { text, images: [{ mediaType: "image/png", data: image }] });
      return { ...direct(host), LM_DESKTOP_TEXT: text, LM_FAULT_URL: await h.proxy(host) };
    } },
  { name: "images, on an older LM", photos: true, tests: ["ImagesUITests/testImagesOverADirectConnection", "ImagesUITests/testImagesThroughTheRelay"], async hosts(h) {
    const from = await h.oldLM(), [near, far] = await Promise.all([h.host("direct", [], from), h.host("away", [], from).then((host) => h.relay(host))]);
    return { ...direct(near), ...away(far), LM_OLD_HOST: "1" };
  } },
  { name: "links", tests: ["ChatLinkUITests"], async hosts(h) {
    const host = await h.host("jobs", ["--workers", "14"]), job = await handOut(host);
    await needsOwner(host, job);
    return { ...direct(host), ...job.env, LM_NEEDS_LINK: "1" };
  } },
  { name: "names, message board", tests: ["WorkerNamesUITests", "MessageBoardUITests"], async hosts(h) {
    const [host, old] = await Promise.all([h.host("jobs", ["--workers", "14"]), h.oldLM().then((from) => h.host("old", [], from))]);
    await handOut(host);
    await host.ask("Fill the board");
    await host.ask("Bring in the teammates");
    return { ...direct(host), LM_OLD_HOST_URL: old.base, LM_OLD_HOST_TOKEN: old.token };
  } },
  { name: "message board through the relay", tests: ["MessageBoardUITests"], async hosts(h) {
    const [host, old] = await Promise.all([h.host("jobs", ["--workers", "14"]), h.oldLM().then((from) => h.host("old", [], from))]);
    await handOut(host);
    await host.ask("Fill the board");
    return { ...direct(host), ...away(await h.relay(host)), LM_THROUGH_RELAY: "1", LM_OLD_HOST_URL: old.base, LM_OLD_HOST_TOKEN: old.token };
  } },
  { name: "team, folding", folding: true, tests: ["TeammatesUITests/testFoldingKeepsTheInvitation"], hosts: team },
  { name: "folding", folding: true, photos: true,
    tests: ["FoldUITests", "MessageBoardUITests/testFoldingKeepsThePlaceInAPost", "MessageBoardUITests/testFoldingKeepsThePlaceInTheList"], async hosts(h) {
      const host = await h.host("jobs", ["--workers", "14"]), job = await handOut(host);
      await host.ask("Fill the board");
      return { ...direct(host), ...job.env, LM_SLOW_URL: await h.proxy(host, ["--seconds", "20"]) };
    } },
];
/** What no group names. */
const OTHER: Group = { name: "other", tests: [], hosts: plain };
const UNIT: Group = { name: "unit", tests: [], hosts: async () => ({}) };

/** Tests that skip themselves for a good reason. Any other skipped test makes the run fail. */
const EXPECTED: { tests: RegExp; when: () => boolean; why: string }[] = [
  { tests: /^(MessageBoard|Teammates)UITests\/testFolding/, when: () => !!process.env.TEST_RUNNER_LM_OPEN, why: "it starts with a closed phone, and TEST_RUNNER_LM_OPEN opens it" },
];

/** 14 jobs for 14 workers. The tests follow the last one. */
async function handOut(host: Host) {
  const title = "Plan the launch event";
  await host.ask("Hand out the jobs");
  const [task, agent] = await until("every job has its worker", async () => {
    const tasks = await host.tasks(), agents = await host.agents(), task = tasks.find((t) => t.title === title);
    const agent = agents.find((a) => a.name === task?.assignee);
    return agents.filter((a) => a.general && a.jobTitle).length === 14 && tasks.filter((t) => t.assignee?.startsWith("worker-")).every((t) => t.status === "in_progress") &&
      task && agent?.label ? [task, agent] as const : undefined;
  });
  return { agent, env: { LM_TASK: String(task.id), LM_CHAT_NAME: agent.label!, LM_CHAT_ID: agent.agentId } };
}
/** Another task asks the owner to go to that worker's chat. */
async function needsOwner(host: Host, { agent }: Awaited<ReturnType<typeof handOut>>) {
  const task = (await host.tasks()).find((t) => t.title === "Write the release notes")!;
  await host.http("PATCH", host.factoryPath + "/tasks/" + task.id, { revision: task.revision, status: "blocked", needsOwner: true,
    note: "Needs you: answer the question in [" + agent.label + "](lm:chat/" + agent.agentId + "). The notes are ready otherwise." });
}

// ------------------------------------------------------------------------------------------------------------- small helpers

class Stop extends Error {}
const sleep = (ms: number) => Bun.sleep(ms);
const say = (text: string) => console.log(new Date().toTimeString().slice(0, 8) + "  " + text);
const seconds = (since: number) => Math.round((Date.now() - since) / 1000) + " s";
async function until<T>(what: string, check: () => Promise<T | undefined | false>, ms = 40_000): Promise<T> {
  for (const end = Date.now() + ms; ;) {
    const got = await check();
    if (got) return got;
    if (Date.now() > end) throw new Stop("Waited " + ms / 1000 + " s, and this didn't happen: " + what + ".");
    await sleep(200);
  }
}
async function run(cmd: string[], o: { cwd?: string; env?: Env; allowFailure?: true; ms?: number } = {}) {
  const p = Bun.spawn(cmd, { cwd: o.cwd, env: o.env, stdin: "ignore", stdout: "pipe", stderr: "pipe", ...(o.ms ? { timeout: o.ms } : {}) });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code && !o.allowFailure) throw new Stop(cmd.slice(0, 4).join(" ") + " failed: " + (err || out).trim().slice(-1500));
  return out;
}
const simctl = (...args: string[]) => run(["xcrun", "simctl", ...args]);
/** A port that is free now. Its number isn't handed out again in this run. */
const taken = new Set<number>();
function freePort(): number {
  const s = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } }), port = s.port;
  s.stop(true);
  if (taken.has(port)) return freePort();
  taken.add(port);
  return port;
}
const startedAt = (pid: number) => Bun.spawnSync(["ps", "-o", "lstart=", "-p", String(pid)]).stdout.toString().trim();
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

// ------------------------------------------------------------------------------------- ending what was started, in every case

type Thing = { what: "process"; pid: number; at: string; name: string } | { what: "simulator"; name: string } | { what: "folder"; path: string }
  | { what: "ssh"; home: string; config: string } | { what: "lock"; pid: number };

/** Runs as a process of its own (--clean-up). It hears of each thing as it starts, and ends them all, the newest first,
 *  when this command closes the pipe or dies. */
async function cleanUp() {
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => {});
  const things: Thing[] = [];
  for await (const line of console) if (line) things.push(JSON.parse(line));
  const left: string[] = [];
  const attempt = async (name: string, f: () => Promise<unknown>) => { try { await f(); } catch (e) { left.push(name + ": " + (e as Error).message); } };
  things.reverse();
  // The app's SSH connection runs in a program of LM's own, which this ends the way LM does.
  for (const t of things) if (t.what === "ssh" && existsSync(join(t.home, ".loxomi/machines/run/lm-test.json")))
    await attempt("the SSH connection", () => run([process.execPath, "--no-env-file", join(ROOT, "packages/cli/src/main.ts"), "machines", "disconnect", "lm-test"],
      { env: hostEnv(t.home, { LM_SSH_CONFIG: t.config }), ms: 20_000 }));
  // A program and what it started form a group of processes. The start time tells it from a later one with the same number.
  const groups = things.filter((t) => t.what === "process").filter((t) => { const now = startedAt(t.pid); return !now || now === t.at; });
  const running = (pid: number) => { try { process.kill(-pid, 0); return true; } catch { return false; } };
  const signal = (pid: number, s: "SIGTERM" | "SIGKILL") => { try { process.kill(-pid, s); } catch { /* it has ended */ } };
  for (const g of groups) signal(g.pid, "SIGTERM");
  for (let i = 0; i < 80 && groups.some((g) => running(g.pid)); i++) await sleep(100);
  for (const g of groups) signal(g.pid, "SIGKILL");
  await sleep(200);
  for (const g of groups) if (running(g.pid)) left.push(g.name + " (process " + g.pid + ")");
  for (const t of things) if (t.what === "simulator") await attempt("the simulator " + t.name, async () => {
    for (const d of await devices()) if (d.name === t.name) {
      if (d.state !== "Shutdown") await simctl("shutdown", d.udid);
      await simctl("delete", d.udid);
    }
  });
  for (const t of things) if (t.what === "folder" && /^\/private\/tmp\/lmt\.\w+$/.test(t.path)) await attempt(t.path, async () => rmSync(t.path, { recursive: true, force: true }));
  for (const t of things) if (t.what === "lock") await attempt(LOCK, async () => { if (holder()?.pid === t.pid) rmSync(LOCK, { force: true }); });
  if (left.length) console.error("This could not be ended:\n  " + left.join("\n  "));
  process.exit(left.length ? 1 : 0);
}

class Ends {
  private cleaner = Bun.spawn([process.execPath, "--no-env-file", import.meta.path, "--clean-up"], { stdin: "pipe", stdout: "inherit", stderr: "inherit", detached: true });
  private ended?: Promise<number>;
  add(thing: Thing) { this.cleaner.stdin.write(JSON.stringify(thing) + "\n"); this.cleaner.stdin.flush(); }
  /** Starts a program in a group of its own, with its output in a file. */
  start(name: string, cmd: string[], o: { env: Env; log: string; cwd?: string }) {
    const log = openSync(o.log, "a"), p = Bun.spawn(cmd, { detached: true, cwd: o.cwd, env: o.env, stdin: "ignore", stdout: log, stderr: log });
    this.add({ what: "process", pid: p.pid, at: startedAt(p.pid), name });
    return p;
  }
  all() { return this.ended ??= (this.cleaner.stdin.end(), this.cleaner.exited); }
}

// -------------------------------------------------------------------------------------------------------------------- hosts

/** Nothing of the owner's environment but the way to the programs. */
function hostEnv(home: string, more: Env = {}): Env {
  return { HOME: home, PATH: dirname(process.execPath) + ":/usr/bin:/bin:/usr/sbin:/sbin", TMPDIR: home, LANG: "en_US.UTF-8", ...more };
}
interface Agent { name: string; agentId: string; label?: string; jobTitle?: string; general?: boolean; running?: boolean; queuedMessages?: number; activity?: { state?: string } }
interface Task { id: number; revision: number; title: string; status: string; assignee: string | null }

class Host {
  readonly base: string; readonly token: string; readonly factoryPath: string; readonly workspace: string; readonly signinPage: string;
  constructor(readonly home: string, project: string) {
    const info = JSON.parse(readFileSync(join(home, "lm-test-host-" + project + ".json"), "utf8")) as Env;
    [this.base, this.token, this.workspace, this.signinPage] = [info.base!, info.token!, info.workspace!, info.signinPage!];
    this.factoryPath = "/factories/" + info.factory;
  }
  async http(method: string, path: string, body?: object) {
    const res = await fetch(this.base + path, { method, headers: { authorization: "Bearer " + this.token, "content-type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}) });
    if (!res.ok) throw new Stop("The test host answered " + res.status + " to " + method + " " + path + ": " + await res.text());
    return res.json() as Promise<any>;
  }
  agents(): Promise<Agent[]> { return this.http("GET", "/agents"); }
  async tasks(): Promise<Task[]> { return (await this.http("GET", this.factoryPath + "/tasks")).tasks; }
  async agent(name: string) {
    const agent = (await this.agents()).find((a) => a.name === name);
    if (!agent) throw new Stop("The test host has no agent " + name + ".");
    return agent;
  }
  /** Writes to the orchestrator, and waits until it has answered. */
  async ask(text: string) {
    const { agentId } = await this.agent("orchestrator");
    await this.http("POST", "/session/" + agentId + "/message", { text, requestKey: crypto.randomUUID() });
    await sleep(500);
    await until("the test host's orchestrator answers “" + text + "”", async () => {
      const a = await this.agent("orchestrator");
      return !a.running && !a.queuedMessages && a.activity?.state === "idle";
    });
  }
}
class Relay {
  readonly page: string; readonly idToken: string; readonly teammates: Env;
  private readonly url: string;
  constructor(private readonly host: Host) {
    const info = JSON.parse(readFileSync(join(host.home, "lm-local-relay.json"), "utf8"));
    [this.page, this.url, this.idToken, this.teammates] = [info.page, info.relay, info.idToken, info.teammates];
  }
  /** What the app sends for a person. */
  async op(token: string, body: object) {
    const res = await fetch(this.url + "/v1/factory", { method: "POST", headers: { authorization: "Bearer " + token, origin: new URL(this.page).origin,
      "content-type": "application/json" }, body: JSON.stringify({ project: this.host.workspace, ...body }) });
    if (!res.ok) throw new Stop("The local relay answered " + res.status + ": " + await res.text());
    return res.json() as Promise<any>;
  }
}

/** The hosts of one group, in a folder of their own. */
class Hosts {
  /** The folder's path is short, because the path of a socket has a limit of about 100 characters. The label names the logs. */
  constructor(private readonly ends: Ends, private readonly shared: Shared, private readonly dir: string, private readonly label: string) { mkdirSync(dir, { recursive: true }); }

  private log(name: string) { return join(this.shared.out, (this.label + " " + name).replace(/\W+/g, "-") + ".log"); }
  private home(name: string) { const home = join(this.dir, name); mkdirSync(home, { recursive: true, mode: 0o700 }); return home; }
  private async up(name: string, cmd: string[], env: Env, ready: () => boolean) {
    const log = this.log(name), p = this.ends.start(name, cmd, { env, log, cwd: env.HOME });
    await until(name + " starts (" + log + ")", async () => {
      if (p.exitCode !== null) throw new Stop(name + " ended at once: " + readFileSync(log, "utf8").trim().slice(-1500));
      return ready();
    });
  }
  /** test-host.ts, from this checkout or from an older one. */
  async host(name: string, args: string[] = [], from = ROOT, project = "Atlas") {
    const home = this.home(name), made = join(home, "lm-test-host-" + project + ".json");
    await this.up("host-" + name, [process.execPath, "--no-env-file", join(from, "apps/ios/TestSupport/test-host.ts"), "--port", String(freePort()),
      "--signin-port", String(freePort()), "--project", project, ...args], hostEnv(home), () => existsSync(made));
    return new Host(home, project);
  }
  async relay(host: Host, args: string[] = [], env: Env = {}) {
    const made = join(host.home, "lm-local-relay.json");
    await this.up("relay-" + basename(host.home), [process.execPath, "--no-env-file", join(SUPPORT, "local-relay.ts"), "--page-port", String(freePort()),
      "--relay-port", String(freePort()), ...args], hostEnv(host.home, env), () => existsSync(made));
    return new Relay(host);
  }
  async proxy(host: Host, args: string[] = []) {
    const url = "http://127.0.0.1:" + freePort(), port = new URL(url).port;
    const p = this.ends.start("fault proxy", [process.execPath, "--no-env-file", join(SUPPORT, "fault-proxy.ts"), "--to", host.base, "--port", port, ...args],
      { env: hostEnv(host.home), log: this.log("proxy") });
    await until("the fault proxy starts", async () => p.exitCode === null && (await fetch(url + "/", { signal: AbortSignal.timeout(1000) }).catch(() => undefined)));
    return url;
  }
  photos() { return this.shared.photos(); }
  oldLM() { return this.shared.oldLM(); }

  /** Another computer for LM's SSH machines: macOS's own sshd on this Mac's loopback, for one new key. Every command runs in
   *  a throwaway HOME, where this checkout is installed as LM and a test host serves the project "demo". */
  async sshMachine() {
    const home = this.home("ssh-machine"), dir = this.home("ssh"), port = freePort(), lm = join(home, ".loxomi/lm"), file = (name: string) => join(dir, name);
    const write = (path: string, lines: string[], mode = 0o600) => writeFileSync(path, lines.join("\n") + "\n", { mode });
    for (const key of ["host", "user"]) await run(["/usr/bin/ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-C", "lm-ios-test", "-f", file(key)]);
    write(file("command"), ["#!/bin/sh", ...Object.entries(hostEnv(home)).map(([k, v]) => k + "='" + v + "'; export " + k), "unset ZDOTDIR ENV BASH_ENV",
      'cd "$HOME" || exit 1', 'exec /bin/sh -c "$SSH_ORIGINAL_COMMAND"'], 0o700);
    write(file("sshd_config"), ["Port " + port, "ListenAddress 127.0.0.1", "HostKey " + file("host"), "AuthorizedKeysFile " + file("user.pub"), "PidFile none", "UsePAM no",
      "StrictModes no", "PasswordAuthentication no", "KbdInteractiveAuthentication no", "SetEnv HOME=" + home, "ForceCommand /bin/sh " + file("command")]);
    write(file("known_hosts"), ["[127.0.0.1]:" + port + " " + readFileSync(file("host.pub"), "utf8").trim()]);
    write(file("ssh_config"), ["Host lm-test", "  HostName 127.0.0.1", "  Port " + port, "  User " + userInfo().username, "  IdentityFile " + file("user"), "  IdentitiesOnly yes",
      "  IdentityAgent none", "  UserKnownHostsFile " + file("known_hosts"), "  GlobalKnownHostsFile /dev/null", "  StrictHostKeyChecking yes"]);
    // What LM's own setup leaves there, with links to this checkout in place of a copy.
    for (const d of ["current", "bin"]) mkdirSync(join(lm, d), { recursive: true, mode: 0o700 });
    for (const name of ["packages", "apps", "node_modules", "package.json", "tsconfig.json"]) symlinkSync(join(ROOT, name), join(lm, "current", name));
    write(join(lm, "current/.lm-commit"), [(await run(["git", "-C", ROOT, "rev-parse", "HEAD"])).trim()]);
    write(join(lm, "bin/lm"), ["#!/bin/sh", 'exec bun --no-env-file "$HOME/.loxomi/lm/current/packages/cli/src/main.ts" "$@"'], 0o700);
    this.ends.start("sshd", ["/usr/sbin/sshd", "-D", "-e", "-f", file("sshd_config")], { env: hostEnv(home), log: this.log("sshd") });
    const config = file("ssh_config");
    const there = await until("the SSH test machine answers", async () => (await run(["/usr/bin/ssh", "-F", config, "lm-test", 'echo "$HOME"'], { allowFailure: true })).trim());
    if (there !== home) throw new Stop("The SSH test machine would use " + there + " as its home. It may only use " + home + ".");
    await this.host("ssh-machine", [], ROOT, "demo");
    return { config, addTo: async (host: Host) => {
      this.ends.add({ what: "ssh", home: host.home, config });
      await run([process.execPath, "--no-env-file", join(ROOT, "packages/cli/src/main.ts"), "machines", "add", "lm-test"], { env: hostEnv(host.home, { LM_SSH_CONFIG: config }), cwd: host.home });
    } };
  }
}

/** What several groups use, made once and only when one needs it. */
class Shared {
  constructor(readonly dir: string, readonly out: string) {}
  private made: { photos?: Promise<string>; oldLM?: Promise<string> } = {};
  photos() { return this.made.photos ??= (async () => {
    const dir = join(this.dir, "photos");
    mkdirSync(dir);
    await run(["swift", join(SUPPORT, "test-photos.swift"), dir]);
    return dir;
  })(); }
  oldLM() { return this.made.oldLM ??= (async () => {
    const dir = join(this.dir, "old-lm"), tar = join(this.dir, "old-lm.tar");
    mkdirSync(dir);
    await run(["git", "-C", ROOT, "archive", "-o", tar, OLD_LM, "--", "package.json", "bun.lock", "tsconfig.json", "packages", "apps"]);
    await run(["tar", "-xf", tar, "-C", dir]);
    writeFileSync(join(dir, "apps/ios/TestSupport/test-host.ts"), await run(["git", "-C", ROOT, "show", OLD_TEST_HOST + ":apps/ios/TestSupport/test-host.ts"]));
    await run([process.execPath, "install", "--frozen-lockfile"], { cwd: dir });
    return dir;
  })(); }
}

// ---------------------------------------------------------------------------------------------------------------- simulators

interface Device { udid: string; name: string; state: string }
async function devices(): Promise<Device[]> { return Object.values(JSON.parse(await simctl("list", "-j", "devices")).devices as Record<string, Device[]>).flat(); }
/** The device type of that name and the newest iOS that has it. */
async function deviceType(name: string) {
  type Runtime = { name: string; version: string; identifier: string; isAvailable: boolean; supportedDeviceTypes: { name: string; identifier: string }[] };
  const found = (JSON.parse(await simctl("list", "-j", "runtimes", "available")).runtimes as Runtime[]).filter((r) => r.name.startsWith("iOS"))
    .sort((a, b) => b.version.localeCompare(a.version, undefined, { numeric: true }))
    .flatMap((r) => r.supportedDeviceTypes.filter((t) => t.name.toLowerCase() === name.toLowerCase()).map((type) => ({ name: type.name, type: type.identifier, runtime: r.identifier, os: r.name })))[0];
  if (!found) throw new Stop("No installed iOS simulator has the device “" + name + "”. See: xcrun simctl list devicetypes");
  return { ...found, folds: /\bDuo\b/.test(found.name) };
}
type Kind = Awaited<ReturnType<typeof deviceType>>;

function holder() { try { return JSON.parse(readFileSync(LOCK, "utf8")) as { pid: number; since: string; root: string }; } catch { return undefined; } }
const onBattery = async () => (await run(["pmset", "-g", "batt"])).includes("'Battery Power'") ? "the Mac runs on its battery" : "";
/** Why a simulator may not start now, or "". */
async function busy() {
  const other = (await devices()).filter((d) => d.state !== "Shutdown").map((d) => d.name);
  const free = Number(/free percentage: (\d+)/.exec(await run(["memory_pressure", "-Q"]))?.[1] ?? 0), load = loadavg()[0]!;
  return [await onBattery(), other.length ? "another simulator runs (" + other.join(", ") + ")" : "", free < MIN_FREE ? free + "% of the memory is free, not " + MIN_FREE + "%" : "",
    load >= MAX_LOAD ? "the load is " + load.toFixed(0) + ", not under " + MAX_LOAD : ""].filter(Boolean).join("; ");
}
/** Waits, and says for what: when the kind of reason changes, and every two minutes. */
async function waitWhile(check: () => Promise<string>) {
  for (let last = "", at = 0; ;) {
    const why = await check(), kind = why.replace(/\d+/g, "");
    if (!why) return;
    if (kind !== last || Date.now() - at > 120_000) { say("Waiting: " + why); last = kind; at = Date.now(); }
    await sleep(5000);
  }
}
async function takeTurn(ends: Ends) {
  await waitWhile(async () => {
    try {
      writeFileSync(LOCK, JSON.stringify({ pid: process.pid, since: new Date().toISOString(), root: ROOT }), { flag: "wx" });
      ends.add({ what: "lock", pid: process.pid });
      return "";
    } catch { /* another run has it */ }
    const h = holder();
    if (h && alive(h.pid)) return "another run of this command, from " + h.root + " since " + new Date(h.since).toTimeString().slice(0, 5);
    rmSync(LOCK, { force: true });
    return "a run that has ended leaves its turn";
  });
}

// ------------------------------------------------------------------------------------------------------------------ results

interface Result { test: string; group: string; device: string; result: "passed" | "failed" | "skipped"; why: string; seconds: number }
/** Every test of a result bundle. */
async function results(bundle: string, group: string, device: string): Promise<Result[]> {
  type Node = { nodeType: string; name: string; result?: string; nodeIdentifier?: string; durationInSeconds?: number; children?: Node[] };
  const out: Result[] = [], tree = JSON.parse(await run(["xcrun", "xcresulttool", "get", "test-results", "tests", "--path", bundle, "--compact"])) as { testNodes: Node[] };
  const messages = (n: Node): string[] => (n.children ?? []).flatMap((c) => [...(/Message/.test(c.nodeType) ? [c.name] : []), ...messages(c)]);
  const walk = (n: Node) => {
    if (n.nodeType !== "Test Case") { n.children?.forEach(walk); return; }
    const result = n.result === "Passed" || n.result === "Expected Failure" ? "passed" : n.result === "Skipped" ? "skipped" : "failed";
    out.push({ test: (n.nodeIdentifier ?? n.name).replace(/\(\)$/, ""), group, device, result, why: messages(n).join(" | "), seconds: n.durationInSeconds ?? 0 });
  };
  tree.testNodes.forEach(walk);
  return out;
}

/** The tests in the source, as Class/test. */
function testsIn(folder: string) {
  return readdirSync(join(IOS, folder)).filter((f) => f.endsWith(".swift")).sort().flatMap((f) => {
    let cls = "";
    return readFileSync(join(IOS, folder, f), "utf8").split("\n").flatMap((line) => {
      cls = /^(?:@\w+(?:\([^)]*\))? )*(?:(?:final|public|open) )*class (\w+)/.exec(line)?.[1] ?? cls;
      const test = /^\s+(?:@\w+ )*func (test\w+)\(\)/.exec(line)?.[1];
      if (test && !cls) throw new Stop(f + ": this command doesn't see which class " + test + " is in.");
      return test ? [cls + "/" + test] : [];
    });
  });
}
/** The tests of each group. One that a group names by itself doesn't run with the rest of its class. */
function plan(all: string[]) {
  const named = new Set(GROUPS.flatMap((g) => g.tests));
  for (const t of named) if (!all.some((x) => x === t || x.startsWith(t + "/"))) throw new Stop("GROUPS names " + t + ", which is no longer a test.");
  const tests = new Map(GROUPS.map((g) => [g, all.filter((t) => g.tests.includes(t) || g.tests.includes(t.split("/")[0]!) && !alone(t))]));
  // The direct and relayed image tests run with the newest LM and with an old one.
  function alone(t: string) { return named.has(t) && !(t.startsWith("ImagesUITests/testImages")); }
  const claimed = new Set([...tests.values()].flat());
  return tests.set(OTHER, all.filter((t) => !claimed.has(t)));
}

// --------------------------------------------------------------------------------------------------------------------- main

function options() {
  const o = { devices: [] as string[], repeat: 1, dark: false, list: false, hosts: false, only: [] as string[] }, args = process.argv.slice(2);
  while (args.length) {
    const a = args.shift()!, value = () => args.shift() ?? usage(a + " needs a value.");
    if (a === "--device") o.devices.push(value());
    else if (a === "--repeat") { o.repeat = Number(value()); if (!(o.repeat >= 1 && o.repeat <= 100 && Number.isInteger(o.repeat))) usage("--repeat takes a number from 1 to 100."); }
    else if (a === "--dark") o.dark = true;
    else if (a === "--list") o.list = true;
    else if (a === "--hosts") o.hosts = true;
    else if (a.startsWith("-")) usage(a === "--help" || a === "-h" ? "" : "There is no option " + a + ".");
    else o.only.push(a.replace(/^LM(UI)?Tests\//, "").replace(/\(\)$/, ""));
  }
  return o;
}
function usage(error: string): never {
  if (error) console.error(error + "\n");
  console.error(readFileSync(import.meta.path, "utf8").split("\n").slice(1).filter((l, i, all) => all.slice(0, i + 1).every((x) => x.startsWith("//"))).slice(0, 10).map((l) => l.slice(3)).join("\n"));
  process.exit(error ? 2 : 0);
}

async function main() {
  const o = options(), unit = testsIn("LMTests"), ui = testsIn("LMUITests"), all = [...unit, ...ui];
  const wanted = (t: string) => !o.only.length || o.only.some((x) => t === x || t.startsWith(x + "/") || x === "unit" && unit.includes(t));
  for (const x of o.only) if (x !== "unit" && !all.some((t) => t === x || t.startsWith(x + "/"))) usage("There is no test or class " + x + ".");
  const groups = [[UNIT, unit] as const, ...plan(ui)].map(([group, tests]) => ({ group, tests: tests.filter(wanted) })).filter((g) => g.tests.length);
  if (o.list) {
    for (const { group, tests } of groups) console.log(group.name + (group.folding ? " (folding iPhone)" : "") + "\n  " + (group === UNIT ? tests.length + " tests" : tests.join("\n  ")));
    return 0;
  }

  const started = Date.now(), out = join(IOS, "build/tests", new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-"));
  mkdirSync(join(out, "screenshots"), { recursive: true });
  const ends = new Ends(), dir = realpathSync(mkdtempSync("/tmp/lmt."));
  ends.add({ what: "folder", path: dir });
  let stopped = false;
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, async () => {
    if (stopped) return;
    stopped = true;
    say("Stopped. Ending what this run started.");
    await ends.all();
    process.exit(130);
  });
  const shared = new Shared(dir, out);
  let folders = 0;
  const hostsOf = (group: Group, label: string) => group.hosts(new Hosts(ends, shared, join(dir, "g" + folders++), label));
  const got: Result[] = [], problems: string[] = [];
  let testing = false;
  const commit = (await run(["git", "-C", ROOT, "rev-parse", "--short", "HEAD"])).trim() + ((await run(["git", "-C", ROOT, "status", "--porcelain", "--", "apps/ios", "packages"])).trim() ? ", with uncommitted changes" : "");
  try {
    if (!existsSync(join(ROOT, "node_modules"))) throw new Stop("Run bun install in " + ROOT + " first.");
    if (o.hosts) {
      await Promise.all(groups.filter((g) => g.group !== UNIT).map(async ({ group }) => {
        const env = await hostsOf(group, group.name);
        say(group.name + ": " + Object.entries(env).map(([k, v]) => k + (/TOKEN$/.test(k) ? "" : "=" + v)).join(" "));
      }));
      return 0;
    }

    const kinds = await Promise.all((o.devices.length ? o.devices : ["iPhone 17", "iPhone Duo"]).map(deviceType));
    // Without --device, the second phone runs only what the first one can't.
    const work = kinds.map((kind, i) => ({ kind, groups: groups.filter((g) => o.devices.length ? kind.folds || !g.group.folding : !!g.group.folding === (i === 1)) })).filter((w) => w.groups.length);
    if (!work.length) throw new Stop("These tests need a folding iPhone. Leave --device out, or choose “iPhone Duo”.");
    await takeTurn(ends);
    await waitWhile(onBattery);
    ends.start("caffeinate", ["/usr/bin/caffeinate", "-i", "-s", "-w", String(process.pid)], { env: hostEnv(dir), log: join(out, "caffeinate.log") });
    // This ticks every second, unless the Mac sleeps.
    let tick = 0;
    setInterval(() => {
      if (testing && tick && Date.now() - tick > 30_000) problems.push("The Mac slept for about " + Math.round((Date.now() - tick) / 1000) + " s while tests ran, so this run doesn't count");
      tick = Date.now();
    }, 1000).unref();
    const project = ["-project", join(IOS, "LM.xcodeproj"), "-derivedDataPath", join(IOS, "build/DerivedData")];
    const xcodebuild = (name: string, args: string[], env: Env = {}) => {
      const log = join(out, name + ".log");
      return { log, p: ends.start("xcodebuild", ["xcodebuild", ...args, ...project], { env: { ...process.env as Env, ...env }, log, cwd: IOS }) };
    };
    let built = false;
    for (const { kind, groups } of work) {
      const name = "lm-ios-test-" + process.pid + "-" + kind.name.replace(/\W+/g, "-");
      ends.add({ what: "simulator", name });
      const udid = (await simctl("create", name, kind.type, kind.runtime)).trim(), destination = ["-destination", "platform=iOS Simulator,id=" + udid];
      if (!built) {
        const at = Date.now(), { p, log } = xcodebuild("build", ["build-for-testing", "-quiet", "-scheme", "LM", ...destination]);
        if (await p.exited) throw new Stop("The build failed (" + log + "):\n" + readFileSync(log, "utf8").split("\n").filter((l) => /error:|FAILED/.test(l)).slice(0, 20).join("\n"));
        say("Built in " + seconds(at));
        built = true;
      }
      await waitWhile(busy);
      const boot = Date.now();
      await simctl("bootstatus", udid, "-b");
      if (o.dark) await simctl("ui", udid, "appearance", "dark");
      if (groups.some((g) => g.group.photos)) { const photos = await shared.photos(); await simctl("addmedia", udid, join(photos, "photo.heic"), join(photos, "screenshot.png")); }
      say(kind.name + " (" + kind.os + ") is up after " + seconds(boot));

      const parts = groups.flatMap((g) => g.group.each ? g.tests.map((t, i) => ({ group: g.group, tests: [t], part: i + 1 })) : [{ ...g, part: 0 }]);
      const rounds = Array.from({ length: o.repeat }, (_, i) => parts.map((p) => ({ ...p, round: i + 1 }))).flat();
      const fileOf = ({ group, part, round }: typeof rounds[number]) => [kind.name, group.name, ...(part ? [part] : []), ...(o.repeat > 1 ? ["run", round] : [])].join(" ").replace(/\W+/g, "-");
      const prepare = (i: number) => rounds[i] && hostsOf(rounds[i].group, fileOf(rounds[i])).then((env) => ({ env }), (error: Error) => ({ error }));
      let hosts = prepare(0);
      for (const [i, part] of rounds.entries()) {
        const ready = await hosts!;
        // The next group's hosts start while this group's tests run.
        hosts = prepare(i + 1);
        const { group, tests } = part, label = kind.name + (o.repeat > 1 ? ", run " + part.round : ""), file = fileOf(part);
        say(group.name + ": " + tests.length + (tests.length === 1 ? " test" : " tests") + " on " + label);
        const missing = (why: string) => got.push(...tests.map((test) => ({ test, group: group.name, device: label, result: "failed" as const, why, seconds: 0 })));
        if ("error" in ready) { missing("its hosts didn't start: " + ready.error.message); console.log("          " + ready.error.message); continue; }
        const bundle = join(out, file + ".xcresult"), at = Date.now();
        const env = { ...ready.env, LM_SHOTS: join(out, "screenshots", file) };
        const { p, log } = xcodebuild(file, ["test-without-building", "-scheme", group === UNIT ? "LM" : "LMUITests", ...destination, "-resultBundlePath", bundle,
          // Without it, xcodebuild takes ten minutes after a failed test (task 1225).
          "-collect-test-diagnostics", "never", "-parallel-testing-enabled", "NO", "-test-timeouts-enabled", "YES", "-maximum-test-execution-time-allowance", "900",
          ...(group === UNIT && tests.length === unit.length ? [] : tests.map((t) => "-only-testing:" + (group === UNIT ? "LMTests/" : "LMUITests/") + t))],
          Object.fromEntries(Object.entries(env).map(([k, v]) => ["TEST_RUNNER_" + k, v])));
        testing = true;
        await p.exited;
        testing = false;
        const rows = existsSync(bundle) ? await results(bundle, group.name, label) : [];
        got.push(...rows);
        if (group !== UNIT) for (const r of rows) console.log("          " + { passed: "ok      ", failed: "FAILED  ", skipped: "skipped " }[r.result] + r.test + "  " + Math.round(r.seconds) + " s");
        for (const t of tests) if (!rows.some((r) => r.test === t)) problems.push(t + " (" + group.name + ", " + label + ") didn't run. See " + log);
        if (p.exitCode && !rows.some((r) => r.result === "failed")) problems.push("xcodebuild ended with " + p.exitCode + " in the group “" + group.name + "”. See " + log);
        say(group.name + ": " + rows.filter((r) => r.result === "passed").length + " of " + tests.length + " passed, " + seconds(at));
      }
      await simctl("shutdown", udid);
    }
    const notHere = work.some((w) => w.kind.folds) ? [] : groups.filter((g) => g.group.folding).flatMap((g) => g.tests);
    return report(got, problems, { all, asked: new Set(groups.flatMap((g) => g.tests)), notHere, out, started, commit });
  } catch (e) {
    if (stopped) return await new Promise<number>(() => {});
    if (!(e instanceof Stop)) throw e;
    if (got.length) report(got, problems, { all, asked: new Set(), notHere: [], out, started, commit });
    console.error("\n" + e.message);
    return 1;
  } finally {
    if (!stopped && await ends.all()) process.exitCode = 1;
  }
}

function report(got: Result[], problems: string[], o: { all: string[]; asked: Set<string>; notHere: string[]; out: string; started: number; commit: string }) {
  const list = (title: string, lines: string[]) => { if (lines.length) console.log("\n" + title + " (" + lines.length + ")\n  " + lines.join("\n  ")); };
  const where = (r: Result) => r.test + " (" + r.group + ", " + r.device + "): " + (r.why || "no reason given");
  const skipped = got.filter((r) => r.result === "skipped"), reason = (r: Result) => EXPECTED.find((e) => e.when() && e.tests.test(r.test))?.why;
  const failed = got.filter((r) => r.result === "failed"), surprise = skipped.filter((r) => !reason(r));
  list("FAILED", failed.map(where));
  list("SKIPPED, AND NOBODY EXPECTED IT", surprise.map(where));
  list("NOT A COMPLETE RUN", problems);
  list("Skipped, as expected", [...skipped.filter(reason).map((r) => r.test + " (" + r.device + "): " + reason(r)), ...o.notHere.map((t) => t + ": needs a folding iPhone")]);
  const left = o.asked.size ? o.all.filter((t) => !o.asked.has(t)).length : 0, bad = failed.length + surprise.length + problems.length;
  console.log("\n" + (bad ? "FAILED" : "PASSED") + ": " + got.filter((r) => r.result === "passed").length + " passed, " + failed.length + " failed, " +
    (skipped.length + o.notHere.length) + " skipped" + (left ? ". Not asked for: " + left + " of " + o.all.length + " tests" : "") + ". " + Math.round((Date.now() - o.started) / 60_000) + " min.");
  console.log("Commit: " + o.commit + "\nResults, logs and screenshots: " + o.out);
  writeFileSync(join(o.out, "results.json"), JSON.stringify({ passed: !bad, commit: o.commit, results: got, problems, skippedHere: o.notHere, notAskedFor: left }, null, 1));
  return bad ? 1 : 0;
}

if (process.argv[2] === "--clean-up") await cleanUp();
else process.exit(await main() || Number(process.exitCode ?? 0));

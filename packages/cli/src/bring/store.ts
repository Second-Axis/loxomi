// The state of "Bring your agents" on a teammate's computer (task 981). It is a file, so closing the screen, quitting LM.app or
// restarting the Mac loses nothing. The study is a process of its own: only that process writes run.json, and only the
// commands here write state.json. The digests of the sessions are there while a study runs and are deleted after it.
import { readBroughtAgent, readContribution, scriptsOf, type Contribution } from "@secondaxis/core";
import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { Accounts, atomicFile, privateDir } from "../accounts";
import { remotesOf, sameProject } from "../../../../apps/factory-ui/lib/team/checkout";
import { checkoutsOf, digestSessions, type PastSessions } from "../pastSessions";
import { cleaner, hiddenText, holdsCredential, nothingHidden, Quotes } from "./clean";
import { askEngine, engineEnv, engineStates, EngineError, type Ask, type EngineState } from "./engine";
import { existingAgents, homesOf, type Homes } from "./existing";
import { ownLogin, ownSignins, signinGone } from "./signins";
import { drafts, outgoing, prepare, revised, REVISE_SCHEMA, revisePrompt, studyPrompt, STUDY_SCHEMA, type Draft, type Engine } from "./study";

export type Step = "start" | "studying" | "review" | "sent";
type Run = { id: string; kind: "study" | "revise"; at: number; tries: number; request?: string; about?: string };
export type Said = { who: "you" | "setup"; text: string; about?: string; at: number };
export type State = {
  version: 1; step: Step; checkout: string; engine: Engine; instructions: string;
  /** The Claude account in LM that it runs on. Without it, the program's own sign-in. */
  signin?: string;
  run?: Run; problem?: { text: string; fix: EngineError["fix"] | "stopped" };
  drafts: Draft[]; reason: string; past?: { sessions: number; from: string | null; to: string | null };
  talk: Said[]; sent?: { id: string; at: number; agents: { id: string; name: string }[] };
};
type RunFile = { id: string; pid: number; phase: "collect" | "read" | "write" | "done" | "failed"; read: number; sessions: number;
  result?: Pick<State, "drafts" | "reason"> & { past?: State["past"]; answer?: string }; problem?: NonNullable<State["problem"]> };
/** What the screen gets. */
export type View = Omit<State, "version" | "run"> & { running?: { kind: Run["kind"]; at: number; phase: "collect" | "read" | "write"; read: number; sessions: number; about?: string } };

export class BringProblem extends Error {}
export type Deps = {
  root?: string; home?: string; homes?: Homes; now?: () => number;
  /** Starts the study's own process. Tests run it in this one. */
  start?: (key: string, run: string) => void;
  ask?: (engine: Engine, o: Ask) => Promise<unknown>;
  engines?: () => Promise<EngineState[]>;
  /** LM's accounts on this computer. */
  accounts?: Accounts;
};
const KEY = /^[A-Za-z0-9_-]{1,100}$/, TRIES = 3;
const LIMIT = { instructions: 2000, request: 2000 };

/** The process with this number is that study, not another one that got its number later. */
function studyRuns(pid: number, id: string) {
  const out = spawnSync("/bin/ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" });
  return out.status === 0 && out.stdout.includes(id);
}
const real = (path: string) => { try { return realpathSync(path); } catch { return path; } };

export class Bring {
  private readonly dir: string; private readonly home: string; private readonly homes: Homes;
  private readonly now: () => number; private readonly accounts: Accounts;
  /** A study to start once the state is saved. */
  private next?: Run;
  constructor(private readonly key: string, private readonly o: Deps = {}) {
    if (!KEY.test(key)) throw new BringProblem("LM doesn't know this project.");
    this.home = o.home ?? homedir();
    this.homes = o.homes ?? homesOf(process.env, this.home);
    const root = o.root ?? join(this.home, ".loxomi");
    this.dir = join(root, "bring", key);
    this.accounts = o.accounts ?? new Accounts(root);
    this.now = o.now ?? Date.now;
  }
  private file(name: string) { return join(this.dir, name); }
  private json<T>(name: string): T | undefined { try { return JSON.parse(readFileSync(this.file(name), "utf8")) as T; } catch { return undefined; } }
  private get saved(): State {
    const s = this.json<State>("state.json");
    return s?.version === 1 ? s : { version: 1, step: "start", checkout: "", engine: "claude", instructions: "", drafts: [], reason: "", talk: [] };
  }

  /** One command changes the state at a time. A lock whose process is gone doesn't count. */
  private async change<T>(work: (s: State) => T | Promise<T>): Promise<T> {
    privateDir(join(this.dir, "..")); privateDir(this.dir);
    const lock = this.file("state.lock");
    for (let tries = 0; ; tries++) {
      try { const fd = openSync(lock, "wx", 0o600); writeFileSync(fd, String(process.pid)); closeSync(fd); break; }
      catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        const pid = Number((() => { try { return readFileSync(lock, "utf8"); } catch { return ""; } })());
        let gone = false;
        if (pid) try { process.kill(pid, 0); } catch (k) { gone = (k as NodeJS.ErrnoException).code === "ESRCH"; }
        if (gone || tries > 100) rmSync(lock, { force: true }); else await Bun.sleep(50);
      }
    }
    try {
      const s = this.saved, out = await work(s);
      atomicFile(this.file("state.json"), s);
      // Only now, as the study reads its order from that file.
      if (this.next) this.launch(this.next);
      return out;
    } finally { delete this.next; rmSync(lock, { force: true }); }
  }

  /** The state now. A study that is done is taken over, and one whose process ended early starts again. */
  async look(): Promise<View> {
    if (!this.saved.run) return this.view(this.saved);
    return this.change((s) => { this.settle(s); return this.view(s); });
  }
  private settle(s: State) {
    const run = s.run;
    if (!run) return;
    const r = this.json<RunFile>("run.json"), mine = r?.id === run.id ? r : undefined;
    if (mine?.phase === "done" && mine.result) {
      s.drafts = mine.result.drafts; s.step = "review"; delete s.run; delete s.problem;
      if (run.kind === "study") { s.reason = mine.result.reason; if (mine.result.past) s.past = mine.result.past; }
      else s.talk.push({ who: "setup", text: mine.result.answer || "I changed it as you asked.", ...(run.about ? { about: run.about } : {}), at: this.now() });
    } else if (mine?.phase === "failed") this.failed(s, mine.problem!);
    // It gets a moment to start. After that its process has to be there.
    else if (mine ? !studyRuns(mine.pid, run.id) : this.now() - run.at > 20_000) {
      if (run.tries >= TRIES) this.failed(s, { text: "The study ended early " + TRIES + " times. Start it again.", fix: "retry" });
      else { s.run = { ...run, id: crypto.randomUUID(), at: this.now(), tries: run.tries + 1 }; this.next = s.run; }
    } else return;
    if (!s.run) rmSync(this.file("run.json"), { force: true });
  }
  private failed(s: State, problem: NonNullable<State["problem"]>) {
    const kind = s.run!.kind;
    s.problem = problem; delete s.run;
    s.step = kind === "revise" ? "review" : "start";
    this.clear();
  }
  private view(s: State): View {
    const { version: _, run, ...rest } = s;
    if (!run) return rest;
    const r = this.json<RunFile>("run.json"), mine = r?.id === run.id ? r : undefined;
    return { ...rest, running: { kind: run.kind, at: run.at, phase: mine && mine.phase !== "done" && mine.phase !== "failed" ? mine.phase : "collect", read: mine?.read ?? 0, sessions: mine?.sessions ?? 0, ...(run.about ? { about: run.about } : {}) } };
  }
  private clear() { for (const f of ["work", "aside"]) rmSync(this.file(f), { recursive: true, force: true }); }

  /** What the screen before the study needs: the person's programs, and folders of this project on this computer. */
  async choices(remotes: string[] = []): Promise<{ engines: EngineState[]; folders: string[] }> {
    return { engines: await (this.o.engines ?? (() => engineStates(engineEnv(), ownSignins(this.accounts))))(), folders: this.folders(remotes) };
  }
  /** The project's checkouts among the folders this person works in: those whose Git address is the team's. */
  private folders(remotes: string[]): string[] {
    if (!remotes.length) return [];
    const seen = new Set<string>(), found = new Map<string, number>();
    const consider = (path: unknown, at: number) => {
      if (typeof path !== "string" || !isAbsolute(path) || seen.has(path)) return;
      seen.add(path);
      if (!existsSync(path) || !sameProject(remotesOf(path), remotes)) return;
      const main = checkoutsOf(path).find((c) => existsSync(join(c, ".git")) && statSync(join(c, ".git")).isDirectory()) ?? path;
      found.set(real(main), Math.max(found.get(real(main)) ?? 0, at));
    };
    for (const file of this.sessionFiles()) consider(cwdOf(file.path), file.at);
    return [...found].sort((a, b) => b[1] - a[1]).map(([p]) => p);
  }
  /** The newest session of each folder Claude Code knows, and Codex's newest sessions. */
  private sessionFiles() {
    const files: { path: string; at: number }[] = [], at = (path: string) => { try { return statSync(path).mtimeMs; } catch { return 0; } };
    const projects = join(this.homes.claude, "projects");
    for (const dir of existsSync(projects) ? readdirSync(projects) : []) try {
      const newest = readdirSync(join(projects, dir)).filter((f) => f.endsWith(".jsonl")).map((f) => ({ path: join(projects, dir, f), at: at(join(projects, dir, f)) })).sort((a, b) => b.at - a.at)[0];
      if (newest) files.push(newest);
    } catch { /* not a folder */ }
    const codex = join(this.homes.codex, "sessions");
    for (const f of (existsSync(codex) ? readdirSync(codex, { recursive: true, encoding: "utf8" }) : []).filter((f) => f.endsWith(".jsonl")).sort().slice(-300)) files.push({ path: join(codex, f), at: at(join(codex, f)) });
    return files.sort((a, b) => b.at - a.at);
  }
  /** A folder the person named, if it is a checkout of this project. */
  folder(path: string, remotes: string[] = []): string {
    const at = resolve(path.trim().replace(/^~(?=\/|$)/, this.home));
    if (!path.trim() || !existsSync(at) || !statSync(at).isDirectory()) throw new BringProblem("There is no folder " + path.trim() + " on this Mac.");
    if (remotes.length && !sameProject(remotesOf(at), remotes)) throw new BringProblem(basename(at) + " isn't a checkout of this project. Choose the folder with the project's code.");
    return real(at);
  }

  async start(o: { checkout: string; engine: Engine; signin?: string; instructions?: string; remotes?: string[] }): Promise<View> {
    const checkout = this.folder(o.checkout, o.remotes), instructions = (o.instructions ?? "").trim();
    if (instructions.length > LIMIT.instructions) throw new BringProblem("The instructions are longer than " + LIMIT.instructions + " characters.");
    if (o.engine !== "claude" && o.engine !== "codex") throw new BringProblem("Choose Claude Code or Codex.");
    if (o.signin !== undefined && (o.engine !== "claude" || !ownSignins(this.accounts).some((s) => s.id === o.signin))) throw new BringProblem("That Claude sign-in isn't on this Mac any more. Choose another one.");
    return this.change((s) => {
      this.settle(s);
      if (s.run) throw new BringProblem("The study is running already.");
      Object.assign(s, { step: "studying", checkout, engine: o.engine, instructions, drafts: [], reason: "", talk: [] });
      delete s.problem; delete s.past; delete s.sent; delete s.signin;
      if (o.signin !== undefined) s.signin = o.signin;
      s.run = { id: crypto.randomUUID(), kind: "study", at: this.now(), tries: 1 };
      this.next = s.run;
      return this.view(s);
    });
  }
  async stop(): Promise<View> {
    return this.change((s) => {
      if (!s.run) return this.view(s);
      const r = this.json<RunFile>("run.json");
      // The study leads a process group of its own, so its Claude Code or Codex ends with it.
      if (r?.id === s.run.id && studyRuns(r.pid, r.id) && r.pid !== process.pid) try { process.kill(-r.pid, "SIGTERM"); } catch { /* It just ended. */ }
      this.failed(s, { text: s.run.kind === "study" ? "You stopped the study." : "You stopped the change.", fix: "stopped" });
      rmSync(this.file("run.json"), { force: true });
      return this.view(s);
    });
  }
  /** Ask the setup agent for a change, to one agent or to all. */
  async write(text: string, about?: string): Promise<View> {
    const request = text.trim();
    if (!request || request.length > LIMIT.request) throw new BringProblem("Write up to " + LIMIT.request + " characters.");
    return this.change((s) => {
      this.settle(s);
      if (s.run || s.step !== "review") throw new BringProblem("The setup agent is still busy. Wait until it is done.");
      if (about && !s.drafts.some((d) => d.id === about)) throw new BringProblem("That agent isn't in the list any more.");
      s.talk.push({ who: "you", text: request, ...(about ? { about } : {}), at: this.now() });
      delete s.problem;
      s.run = { id: crypto.randomUUID(), kind: "revise", at: this.now(), tries: 1, request, ...(about ? { about } : {}) };
      this.next = s.run;
      return this.view(s);
    });
  }
  /** The person's own change to one agent. What they write is cleaned too, and the answer says what was taken out. */
  async edit(id: string, changes: Record<string, unknown>): Promise<View> {
    return this.change((s) => {
      const at = s.drafts.findIndex((d) => d.id === id), old = s.drafts[at];
      if (!old) throw new BringProblem("That agent isn't in the list any more.");
      if (s.run) throw new BringProblem("The setup agent is still busy. Wait until it is done.");
      const { selected, ...text } = changes;
      if (selected !== undefined && typeof selected !== "boolean") throw new BringProblem("Invalid request.");
      const hid = nothingHidden(), clean = cleaner(checkoutsOf(s.checkout), this.home);
      const deep = (v: unknown): unknown => typeof v === "string" ? clean(v, hid) : Array.isArray(v) ? v.map(deep) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, deep(x)])) : v;
      const next = readBroughtAgent({ ...outgoing(old), ...(deep(text) as object), id });
      if (s.drafts.some((d) => d.id !== id && d.name.toLowerCase() === next.name.toLowerCase())) throw new BringProblem("Another agent is called " + next.name + ".");
      const note = hiddenText(hid);
      s.drafts[at] = { ...old, ...next, selected: selected ?? old.selected, notes: note ? [...new Set([...old.notes, note.replace("Taken out:", "Taken out of your change:")])] : old.notes };
      return this.view(s);
    });
  }

  /** Exactly what would be sent now, read as strictly as the factory reads it. */
  preview(): { contribution: Contribution; bytes: number; scripts: { agent: string; files: string[] }[] } {
    const chosen = this.saved.drafts.filter((d) => d.selected).map(outgoing);
    if (!chosen.length) throw new BringProblem("Select at least one agent.");
    const contribution = readContribution({ version: 1, agents: chosen }, holdsCredential);
    return { contribution, bytes: JSON.stringify(contribution).length, scripts: contribution.agents.flatMap((a) => { const files = scriptsOf(a); return files.length ? [{ agent: a.name, files }] : []; }) };
  }
  async sent(id: string): Promise<View> {
    if (!KEY.test(id)) throw new BringProblem("Invalid request.");
    return this.change((s) => {
      s.sent = { id, at: this.now(), agents: s.drafts.filter((d) => d.selected).map(({ id, name }) => ({ id, name })) };
      s.step = "sent"; delete s.problem;
      return this.view(s);
    });
  }
  /** Back to an earlier screen: "review" keeps the agents, "start" is for a new study. */
  async back(to: "start" | "review"): Promise<View> {
    return this.change((s) => {
      if (s.run) throw new BringProblem("Stop the study first.");
      if (to === "review" && !s.drafts.length) throw new BringProblem("There is nothing to review yet.");
      s.step = to; delete s.problem;
      return this.view(s);
    });
  }

  private launch(run: Run) {
    if (this.o.start) return this.o.start(this.key, run.id);
    // It outlives this command, the page and LM.app. LM's own launcher started this command, so its Bun starts the study.
    const child = spawn(process.execPath, ["--no-env-file", process.argv[1]!, "bring", "run", this.key, run.id], { detached: true, stdio: "ignore", cwd: this.home, env: process.env });
    child.unref();
  }

  /** The study itself, in a process of its own. */
  async run(id: string): Promise<void> {
    const s = this.saved, run = s.run;
    if (run?.id !== id) return;
    const at: RunFile = { id, pid: process.pid, phase: "collect", read: 0, sessions: 0 };
    const tell = (more: Partial<RunFile>) => { Object.assign(at, more); if (this.saved.run?.id === id) atomicFile(this.file("run.json"), at); };
    tell({});
    const work = this.file("work");
    try {
      this.clear(); mkdirSync(work, { recursive: true, mode: 0o700 });
      const past: PastSessions = await digestSessions(s.checkout, join(work, "sessions"), this.homes);
      const checkouts = checkoutsOf(s.checkout), opened = new Set<string>();
      const existing = run.kind === "study" ? existingAgents(s.checkout, this.homes) : [];
      const m = prepare(work, existing, checkouts, this.home, past.sessions);
      const ask = async (prompt: string, schema: object, sessions: number) => {
        tell({ phase: "read", sessions });
        const login = s.signin === undefined ? {} : { login: await ownLogin(this.accounts, s.signin) };
        return (this.o.ask ?? askEngine)(s.engine, { folder: work, aside: this.file("aside"), prompt, schema, ...login, onWrite: () => tell({ phase: "write" }),
          onFile: (f) => { const n = basename(f); if (/^\d+\.md$/.test(n) && !opened.has(n)) { opened.add(n); tell({ phase: "read", read: opened.size }); } } });
      };
      if (run.kind === "study") {
        // Nothing to read is an answer too, and costs nothing.
        const answer = past.sessions || existing.length ? await ask(studyPrompt({ sessions: past.sessions, agents: existing.filter((e) => e.kind !== "skill").length,
          skills: existing.filter((e) => e.kind === "skill").length, ...(s.instructions ? { instructions: s.instructions } : {}) }), STUDY_SCHEMA, past.sessions)
          : { agents: [], existing: [], reason: "You have no past sessions in this project on this Mac, and no agents or skills of your own." };
        tell({ phase: "done", result: { ...drafts(answer, m), past: { sessions: past.sessions, from: past.from, to: past.to } } });
      } else {
        writeFileSync(join(work, "drafts.json"), JSON.stringify(s.drafts.map(({ selected: _, notes: __, ...d }) => d), null, 1), { mode: 0o600 });
        // What the person asks for is their own words now, so it may be used. What they said in a session may not.
        const answer = await ask(revisePrompt({ request: run.request!, ...(run.about ? { only: run.about } : {}) }), REVISE_SCHEMA, 0);
        const next = revised(s.drafts, answer, m.clean, past.sessions ? m.quotes : new Quotes());
        tell({ phase: "done", result: { drafts: next.drafts, reason: s.reason, answer: next.answer } });
      }
    } catch (error) {
      // The program can't say which account it was. The person has a name for it.
      const own = error instanceof EngineError && error.fix === "sign-in" && ownSignins(this.accounts).find((o) => o.id === s.signin), e = own ? signinGone(own.name) : error;
      tell({ phase: "failed", problem: e instanceof EngineError ? { text: e.message, fix: e.fix } : { text: "The study couldn't finish. " + (e instanceof Error ? e.message : String(e)).slice(0, 300), fix: "retry" } });
    } finally { this.clear(); }
  }
}

/** The folder a session was started in, from its first lines. */
function cwdOf(file: string): string | undefined {
  let fd: number;
  try { fd = openSync(file, "r"); } catch { return; }
  try {
    const chunk = Buffer.alloc(64 * 1024), text = chunk.subarray(0, readSync(fd, chunk, 0, chunk.length, 0)).toString("utf8");
    const m = /"cwd":("(?:[^"\\]|\\.)*")/.exec(text);
    return m ? JSON.parse(m[1]!) as string : undefined;
  } catch { return; }
  finally { closeSync(fd); }
}

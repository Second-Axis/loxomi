// The tools LM needs that the app can't ship: Claude Code (its license doesn't allow a copy), Codex
// (its own installer keeps it current) and Git (part of Apple's Command Line Tools). The app looks for
// them where LM's hosts do, and installs one only when the person clicks its button, with the vendor's
// own installer. Only the built-in LM uses this: a checkout's tools are its owner's business.
import { spawn, type ChildProcess } from "node:child_process";
import { accessSync, constants, createWriteStream, existsSync, mkdirSync, statSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { run, type Run } from "./lm";

export type ToolId = "claude" | "codex" | "git";
export type ToolView = { id: ToolId; name: string; path?: string; state: "checking" | "found" | "missing" | "installing" | "failed"; detail?: string; hasLog?: boolean };
export const TOOL_NAMES: Record<ToolId, string> = { claude: "Claude Code", codex: "Codex", git: "Git" };
export const TOOL_IDS = Object.keys(TOOL_NAMES) as ToolId[];

/** The vendors' published install commands: `curl -fsSL <url> | bash` (Claude Code), `| sh` (Codex). */
export const INSTALLERS = {
  claude: { url: "https://claude.ai/install.sh", shell: "/bin/bash" },
  codex: { url: "https://chatgpt.com/codex/install.sh", shell: "/bin/sh" },
} as const;
/** The same thing in two steps, so a download that breaks off never runs half a script. */
const FETCH_AND_RUN = 'set -eu; f=$(/usr/bin/mktemp -t lm-install); trap \'rm -f "$f"\' EXIT; '
  + '/usr/bin/curl -fsSL --proto "=https" "$1" -o "$f"; "$2" "$f"';

const executable = (file: string) => {
  try { accessSync(file, constants.X_OK); return statSync(file).isFile(); } catch { return false; }
};
export function onPath(name: string, path: string, skip: string[] = []) {
  return path.split(delimiter).filter(d => d && !skip.includes(d)).map(d => join(d, name)).find(executable);
}

export type ToolsOptions = {
  home: string;
  /** The PATH LM's hosts get. */
  path: () => string;
  logDir: string;
  onChange: () => void;
  exec?: Run;
  shell?: string;
  /** Tests: a folder of <tool>.sh scripts that stand in for the vendors' installers. */
  stubs?: string;
  env?: NodeJS.ProcessEnv;
  pollMs?: number;
};

export class Tools {
  private found: Partial<Record<ToolId, string>> = {};
  private checked = false;
  private running = new Map<ToolId, { child?: ChildProcess; detail: string; cancelled?: boolean }>();
  private failed = new Map<ToolId, string>();
  /** Folders of a login shell's PATH that have a CLI the app's own PATH lacks (nvm, npm prefixes). */
  extraDirs: string[] = [];
  private exec: Run;
  private env: NodeJS.ProcessEnv;

  constructor(private o: ToolsOptions) { this.exec = o.exec ?? run; this.env = o.env ?? process.env; }

  list(): ToolView[] {
    return TOOL_IDS.map(id => {
      const base = { id, name: TOOL_NAMES[id], hasLog: existsSync(this.log(id)) };
      const at = this.running.get(id);
      if (at) return { ...base, state: "installing" as const, detail: at.detail };
      if (this.found[id]) return { ...base, state: "found" as const, path: this.found[id]! };
      if (!this.checked) return { ...base, state: "checking" as const };
      const why = this.failed.get(id);
      return why ? { ...base, state: "failed" as const, detail: why } : { ...base, state: "missing" as const };
    });
  }
  /** An agent can run: at least one of the two CLIs is here. */
  get hasEngine() { return !!(this.found.claude || this.found.codex); }
  log(id: ToolId) { return join(this.o.logDir, "install-" + id + ".log"); }

  private path() { return [this.o.path(), ...this.extraDirs].join(delimiter); }

  async refresh() {
    this.locate();
    if (!this.hasEngine) { await this.askShell(); this.locate(); }
    const git = await this.git();
    if (git) this.found.git = git; else delete this.found.git;
    this.checked = true;
    this.o.onChange();
  }

  /** Where hosts look (cli engines.ts, accounts.ts codexBinary). */
  private locate() {
    const own = { claude: join(this.o.home, ".local", "bin", "claude"), codex: join(this.o.home, ".loxomi", "runtime", "node_modules", ".bin", "codex") };
    for (const id of ["claude", "codex"] as const) {
      const file = executable(own[id]) ? own[id] : onPath(id, this.path());
      if (file) { this.found[id] = file; this.failed.delete(id); } else delete this.found[id];
    }
  }

  /** An app opened from Finder doesn't get the PATH set in ~/.zshrc, where nvm and npm put a CLI. */
  private async askShell() {
    const shell = this.o.shell ?? this.env.SHELL ?? "/bin/zsh";
    const out = await this.exec(shell, ["-ilc", 'printf "\\n__LM_PATH__%s\\n" "$PATH"'],
      { cwd: this.o.home, env: { ...this.env, HOME: this.o.home, TERM: "dumb" }, timeout: 5_000 }).catch(() => undefined);
    const path = out && /^__LM_PATH__(.+)$/m.exec(out.stdout)?.[1];
    if (!path) return;
    this.extraDirs = [...new Set((["claude", "codex"] as const).map(id => onPath(id, path)).filter((f): f is string => !!f).map(f => dirname(f)))];
  }

  /** /usr/bin/git only forwards to Apple's developer tools, and asks to install them when they are missing.
   *  So look for the real one, and never run git to find out. */
  private async git() {
    const other = onPath("git", this.path(), ["/usr/bin"]);
    if (other) return other;
    const dir = (await this.exec("/usr/bin/xcode-select", ["-p"], { cwd: "/", env: this.env, timeout: 5_000 }).catch(() => undefined));
    const git = dir?.code === 0 && join(dir.stdout.trim(), "usr", "bin", "git");
    return git && executable(git) ? git : undefined;
  }

  /** Run one tool's installer. Resolves true once the tool is there. Called only for a click on its button. */
  async install(id: ToolId): Promise<boolean> {
    if (this.running.has(id)) return false;
    const at: { child?: ChildProcess; detail: string; cancelled?: boolean } = { detail: id === "git" ? "Opening Apple's installer…" : "Downloading the installer…" };
    this.running.set(id, at);
    this.failed.delete(id);
    this.o.onChange();
    let why = "";
    try {
      const code = await this.spawn(id, at);
      if (id === "git" && code === 0) { at.detail = "Finish the install in Apple's window. LM notices when it is done."; this.o.onChange(); await this.waitForGit(at); }
      await this.refresh();
      if (at.cancelled) why = "";
      else if (code !== 0) why = `The installer stopped (exit ${code}). ` + at.detail;
      else if (!this.found[id]) why = "The installer finished, but LM can't find " + TOOL_NAMES[id] + ".";
    } catch (e) { why = (e as Error).message; }
    this.running.delete(id);
    if (why) this.failed.set(id, why.trim());
    this.o.onChange();
    return !!this.found[id];
  }

  private spawn(id: ToolId, at: { child?: ChildProcess; detail: string }): Promise<number | null> {
    const stub = this.o.stubs && join(this.o.stubs, id + ".sh");
    const [file, args] = stub ? ["/bin/sh", [stub]] as const
      : id === "git" ? ["/usr/bin/xcode-select", ["--install"]] as const
      : ["/bin/sh", ["-c", FETCH_AND_RUN, "lm-install", INSTALLERS[id].url, INSTALLERS[id].shell]] as const;
    mkdirSync(this.o.logDir, { recursive: true, mode: 0o700 });
    const log = createWriteStream(this.log(id), { mode: 0o600 });
    return new Promise((done, fail) => {
      // Its own process group, so Cancel ends the script and what it started. No terminal, so no questions.
      const child = spawn(file, [...args], { cwd: this.o.home, detached: true, stdio: ["ignore", "pipe", "pipe"],
        env: { ...this.env, HOME: this.o.home, PATH: this.o.path(), CODEX_NON_INTERACTIVE: "1" } });
      at.child = child;
      const take = (b: Buffer) => {
        log.write(b);
        const line = b.toString().replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").split(/[\r\n]+/).map(l => l.trim()).filter(Boolean).at(-1);
        if (line && line.slice(0, 160) !== at.detail) { at.detail = line.slice(0, 160); this.o.onChange(); }
      };
      child.stdout.on("data", take);
      child.stderr.on("data", take);
      child.once("error", e => { log.end(); fail(e); });
      // "close" waits for the output pipes, which something the installer left running could hold open.
      const end = (code: number | null) => { at.child = undefined; log.end(); done(code); };
      child.once("exit", code => { const t = setTimeout(() => end(code), 1_000); child.once("close", () => { clearTimeout(t); end(code); }); });
    });
  }

  private async waitForGit(at: { cancelled?: boolean }) {
    const every = this.o.pollMs ?? 5_000;
    for (let waited = 0; waited < 60 * 60_000 && !at.cancelled; waited += every) {
      if (await this.git()) return;
      await new Promise(r => setTimeout(r, every));
    }
  }

  /** Stop an install, or stop waiting for Apple's. */
  cancel(id: ToolId) {
    const at = this.running.get(id);
    if (!at) return;
    at.cancelled = true;
    if (at.child?.pid) try { process.kill(-at.child.pid, "SIGTERM"); } catch { /* it just ended */ }
  }
  cancelAll() { for (const id of this.running.keys()) this.cancel(id); }
}

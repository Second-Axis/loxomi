// The app's own copy of the LM web app: the production build of apps/factory-ui bundled in the app
// (Next standalone server.js), run by the app's Node runtime on a private loopback port. It never uses
// 3410, so `lm web start` and the app run side by side. The server reads the app's project list on
// every request and each host's registration under ~/.loxomi itself, as `lm web start` does.
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { join } from "node:path";

export const DEFAULT_PORT = 3430;
const SPAN = 20;

export type ServerEnv = { home: string; path: string; projectsFile: string; commandFile: string; lang?: string; tmpdir?: string;
  /** Where the teams this Mac joined are kept (teams.ts). */
  teamsDir: string;
  /** Test runs only: a stand-in for Google on this Mac. */
  teamsGoogle?: string; teamsSecurity?: string };

/** The server's whole environment: nothing from the app's own environment leaks in (no FACTORY_PROJECTS,
 *  no tokens). NODE_ENV=production; FACTORY_PORT keeps the bridge's exact Host/Origin check in step. */
export function serverEnv(port: number, e: ServerEnv): Record<string, string> {
  return {
    ELECTRON_RUN_AS_NODE: "1",
    NODE_ENV: "production",
    NEXT_TELEMETRY_DISABLED: "1",
    HOSTNAME: "127.0.0.1",
    PORT: String(port),
    FACTORY_PORT: String(port),
    LM_PROJECTS_FILE: e.projectsFile,
    // Which `lm` it runs for "Bring your agents" (apps/factory-ui/lib/study.ts).
    LM_COMMAND_FILE: e.commandFile,
    LM_TEAMS_DIR: e.teamsDir,
    ...(e.teamsGoogle ? { LM_TEAMS_GOOGLE: e.teamsGoogle } : {}),
    ...(e.teamsSecurity ? { LM_TEAMS_SECURITY: e.teamsSecurity } : {}),
    HOME: e.home,
    PATH: e.path,
    ...(e.lang ? { LANG: e.lang } : {}),
    ...(e.tmpdir ? { TMPDIR: e.tmpdir } : {}),
  };
}

export function portFree(port: number): Promise<boolean> {
  return new Promise(done => {
    const s = createServer();
    s.once("error", () => done(false));
    s.listen({ port, host: "127.0.0.1", exclusive: true }, () => s.close(() => done(true)));
  });
}

/** The preferred port, else the next free one in a small fixed range, so the origin (and the web app's
 *  per-origin storage) normally stays the same between launches. */
export async function choosePort(preferred: number, free = portFree) {
  for (let p = preferred; p < preferred + SPAN; p++) if (await free(p)) return p;
  throw new Error(`No free local port in ${preferred}–${preferred + SPAN - 1} for the LM web app.`);
}

export type ServerStatus = { state: "starting" | "ready" | "stopped" | "failed"; port?: number; detail?: string };

export class WebServer {
  private child?: ChildProcess;
  private stopping = false;
  private restarts = 0;
  private log: string[] = [];
  status: ServerStatus = { state: "stopped" };

  constructor(private o: { appDir: string; node: string; preferredPort: number; env: () => ServerEnv;
    onStatus?: (s: ServerStatus) => void; fetch?: typeof fetch }) {}

  get url() { return this.status.port ? "http://127.0.0.1:" + this.status.port : undefined; }

  private set(s: ServerStatus) { this.status = s; this.o.onStatus?.(s); }

  async start(): Promise<string> {
    this.stopping = false;
    const port = this.status.port && await portFree(this.status.port) ? this.status.port : await choosePort(this.o.preferredPort);
    this.set({ state: "starting", port });
    const child = spawn(this.o.node, [join(this.o.appDir, "server.js")], {
      cwd: this.o.appDir, env: serverEnv(port, this.o.env()), stdio: ["ignore", "pipe", "pipe"],
    });
    this.child = child;
    const keep = (b: Buffer) => { this.log.push(...b.toString().split("\n").filter(Boolean)); this.log = this.log.slice(-200); };
    child.stdout?.on("data", keep);
    child.stderr?.on("data", keep);
    let exited = false;
    child.once("exit", (code, signal) => {
      exited = true;
      if (this.child !== child) return;
      this.child = undefined;
      if (this.stopping) return this.set({ state: "stopped" });
      const detail = `The LM web app stopped (${signal ?? "exit " + code}). ` + this.log.slice(-3).join(" ");
      if (this.status.state === "ready" && this.restarts < 3) {
        this.restarts++;
        this.set({ state: "starting", port, detail });
        setTimeout(() => this.start().catch(() => {}), 1000 * this.restarts);
      } else this.set({ state: "failed", port, detail });
    });
    const f = this.o.fetch ?? fetch;
    for (let i = 0; i < 300 && !exited; i++) {
      try {
        const res = await f(`http://127.0.0.1:${port}/`, { redirect: "manual", signal: AbortSignal.timeout(2000) });
        if (res.status < 500) { this.set({ state: "ready", port }); return this.url!; }
      } catch { /* not listening yet */ }
      await new Promise(r => setTimeout(r, 100));
    }
    if (!exited) { this.stopping = true; child.kill("SIGKILL"); }
    const detail = "The LM web app did not start. " + this.log.slice(-5).join(" ");
    this.set({ state: "failed", port, detail });
    throw new Error(detail);
  }

  /** Stop the server and wait for it to exit (SIGTERM, then SIGKILL after 3 s). */
  stop(): Promise<void> {
    this.stopping = true;
    const child = this.child;
    if (!child || child.exitCode !== null) { this.set({ state: "stopped" }); return Promise.resolve(); }
    return new Promise(done => {
      const t = setTimeout(() => child.kill("SIGKILL"), 3000);
      child.once("exit", () => { clearTimeout(t); done(); });
      child.kill("SIGTERM");
    });
  }

  recentLog() { return [...this.log]; }
}

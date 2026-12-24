// The LM built into the app (scripts/bundle-lm.ts: host code, packages and Bun, in Resources/lm).
//
// Hosts don't run from inside LM.app. They are detached processes that outlive the app, and the app's
// own folder can go away under them: a disk image is ejected, an update replaces the bundle, and macOS
// opens a downloaded app from a random read-only path until it is moved. So each version is copied once
// to <data>/runtime/<id> and runs from there. An update adds its own copy beside the old one. The old
// copy goes once no process and no login service uses it. LM's data stays in ~/.loxomi, outside both.
import { existsSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { privateDir, readJson } from "./files";
import { run, type Run } from "./lm";

export type Bundle = { id: string; commit: string; bun: string };
const ID = /^[0-9a-f]{12}-[0-9a-f]{12}$/;

export function readBundle(dir: string): Bundle | undefined {
  const b = readJson(join(dir, "bundle.json")) as Bundle | undefined;
  return b && ID.test(b.id) && typeof b.commit === "string" && typeof b.bun === "string" ? b : undefined;
}

/** The port `lm agents start` gives a project's host (cli agentService.hostArgs). */
export const hostPort = (projectId: string) => 20000 + (parseInt(projectId.slice(0, 8), 16) % 25000);

/** The LM folder and port of a running agent host, from its command line (cli agentService.hostArgs). */
export function hostProcess(command: string): { root: string; port: number } | undefined {
  const m = /\s(\/.+)\/packages\/cli\/src\/main\.ts serve --agents\b.*\s--port (\d+)(\s|$)/.exec(command);
  return m ? { root: m[1]!, port: Number(m[2]) } : undefined;
}

/** Every process's command line on this Mac. */
export async function processes(exec: Run = run): Promise<string[]> {
  const out = await exec("/bin/ps", ["-axww", "-o", "command="], { cwd: "/", env: ENV, timeout: 10_000 });
  if (out.code !== 0) throw new Error("ps failed");
  return out.stdout.split("\n");
}

const ENV = { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" };

export class BuiltinLm {
  readonly bundle: Bundle | undefined;
  private copying?: Promise<string>;

  /** `shipped` is the copy inside the app, `dir` holds the copies hosts run from. */
  constructor(private shipped: string, readonly dir: string, private exec: Run = run, private home = homedir()) {
    this.bundle = readBundle(shipped);
  }

  /** Where this version's hosts run from, once ready() has resolved. */
  get root() { return this.bundle && join(this.dir, this.bundle.id); }
  get isReady() { return !!this.root && readBundle(this.root)?.id === this.bundle!.id; }

  /** Copy this version out of the app unless it is there already. A copy appears whole, by rename. */
  ready(): Promise<string> {
    if (this.isReady) return Promise.resolve(this.root!);
    return this.copying ??= this.copy().finally(() => { this.copying = undefined; });
  }

  private async copy() {
    if (!this.root) throw new Error("This copy of LM.app has no built-in LM. Download the app again.");
    privateDir(this.dir);
    // Only this app writes here, and only one runs at a time, so a partial copy is from an interrupted start.
    for (const name of readdirSync(this.dir)) if (name.startsWith(".copy-")) rmSync(join(this.dir, name), { recursive: true, force: true });
    const partial = join(this.dir, ".copy-" + process.pid);
    // The person already allowed this app to open; its own files don't carry the download mark along. On one
    // volume ditto would clone the files, and a clone keeps the mark whatever the other options say.
    const out = await this.exec("/usr/bin/ditto", ["--noclone", "--noqtn", "--norsrc", "--noextattr", "--noacl", this.shipped, partial], { cwd: "/", env: ENV, timeout: 180_000 });
    if (out.code !== 0 || readBundle(partial)?.id !== this.bundle!.id) {
      rmSync(partial, { recursive: true, force: true });
      const why = /No space left/i.test(out.stderr) ? "This Mac's disk is full." : out.stderr.trim().split("\n").at(-1) ?? "";
      throw new Error(("LM couldn't unpack itself in " + this.dir + ". " + why).trim());
    }
    rmSync(this.root, { recursive: true, force: true });
    renameSync(partial, this.root);
    return this.root;
  }

  /** Projects whose running host came from another version of the app's built-in LM: host port → that version.
   *  With `left`, the checkout the person just left for the built-in LM, also the hosts running from there. */
  async olderHosts(left?: string): Promise<Map<number, string>> {
    const found = new Map<number, string>();
    for (const line of await processes(this.exec)) {
      const host = hostProcess(line);
      if (host && left && host.root === left) found.set(host.port, left);
      if (!line.startsWith(this.dir + "/")) continue;
      const id = line.slice(this.dir.length + 1).split("/")[0]!;
      if (ID.test(id) && id !== this.bundle?.id && host) found.set(host.port, id);
    }
    return found;
  }

  /** Remove older versions nothing uses. When in doubt (ps failed) they stay. */
  async prune(): Promise<string[]> {
    if (!this.isReady) return [];
    const old = readdirSync(this.dir).filter(name => ID.test(name) && name !== this.bundle!.id);
    if (!old.length) return [];
    let used: string[];
    try { used = await processes(this.exec); } catch { return []; }
    const agents = join(this.home, "Library", "LaunchAgents");
    if (existsSync(agents)) for (const name of readdirSync(agents)) {
      if (!/^dev\.loxomi\.agents\..+\.plist$/.test(name)) continue;
      try { used.push(readFileSync(join(agents, name), "utf8")); } catch { return []; }
    }
    const removed = old.filter(name => !used.some(text => text.includes(join(this.dir, name) + "/")));
    for (const name of removed) rmSync(join(this.dir, name), { recursive: true, force: true });
    return removed;
  }
}

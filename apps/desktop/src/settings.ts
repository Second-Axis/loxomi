// The app's own settings, kept beside its project list in the app's data folder. They say which LM the
// app runs: the one built into it, or a checkout.
//
//   1. LM_DESKTOP_LM_ROOT (tests and development)
//   2. the person's choice in Settings: a checkout, or the built-in LM
//   3. the checkout the app was built from, for an app built with one (build-info.json lmRoot)
//   4. the built-in LM
//
// Apps from before the built-in LM always ran a checkout. An app without a checkout of its own that opens
// on such an install keeps that checkout (adopt), once, as if it had been chosen in Settings.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { hostProcess } from "./builtin";
import { readJson, writePrivate } from "./files";
import { DEFAULT_PORT } from "./webServer";

export type BuildInfo = { lmRoot?: string; commit: string; builtAt: string; version: string };
export type SavedSettings = {
  /** Set by every app that has a built-in LM, on its first launch. */
  version?: 1;
  lmRoot?: string;
  /** lmRoot was kept from an earlier install, not chosen in Settings. */
  adopted?: true;
  builtin?: true;
  /** The checkout the last app built with one ran, for a later app without one. */
  buildRoot?: string;
  /** The person has read that agents go on after LM quits (quit.ts). */
  saidAgentsGoOn?: true;
};
export type LmSource = "environment" | "settings" | "adopted" | "build" | "builtin";

export const isCheckout = (dir: string) => existsSync(join(dir, "loxomi")) && existsSync(join(dir, "packages", "cli", "src", "main.ts"));

export class Settings {
  private saved: SavedSettings;
  constructor(private file: string, private build: BuildInfo, private env: NodeJS.ProcessEnv = process.env) {
    const s = readJson(file);
    this.saved = s && typeof s === "object" && !Array.isArray(s) ? s as SavedSettings : {};
  }
  get lmSource(): LmSource {
    if (this.env.LM_DESKTOP_LM_ROOT) return "environment";
    if (this.saved.lmRoot) return this.saved.adopted ? "adopted" : "settings";
    if (this.saved.builtin) return "builtin";
    return this.build.lmRoot ? "build" : "builtin";
  }
  /** The checkout to run, or undefined for the built-in LM. */
  get checkout(): string | undefined {
    const source = this.lmSource;
    return source === "builtin" ? undefined : this.env.LM_DESKTOP_LM_ROOT || this.saved.lmRoot || this.build.lmRoot;
  }
  get port() {
    const p = Number(this.env.LM_DESKTOP_PORT);
    return Number.isInteger(p) && p > 1024 && p < 65000 && p !== 3410 ? p : DEFAULT_PORT;
  }
  get buildInfo() { return this.build; }

  /** On every launch. `earlier` says an app has run with this data folder before; `find` looks for the
   *  checkout an app from before the built-in LM was running. */
  async start(earlier: boolean, find: () => Promise<string | undefined>) {
    const s = this.saved, before = JSON.stringify(s);
    if (this.build.lmRoot) s.buildRoot = this.build.lmRoot;
    else if (!s.lmRoot && !s.builtin && !this.env.LM_DESKTOP_LM_ROOT) {
      const kept = s.buildRoot && isCheckout(s.buildRoot) ? s.buildRoot : earlier && !s.version ? await find() : undefined;
      if (kept) { s.lmRoot = kept; s.adopted = true; }
      delete s.buildRoot;
    }
    s.version = 1;
    if (JSON.stringify(s) !== before) writePrivate(this.file, s);
  }

  private choose(change: Partial<SavedSettings>) {
    const { lmRoot: _l, adopted: _a, builtin: _b, ...rest } = this.saved;
    this.saved = { ...rest, version: 1, ...change };
    writePrivate(this.file, this.saved);
  }
  setCheckout(root: string) { this.choose({ lmRoot: root }); }
  useBuiltin() { this.choose({ builtin: true }); }
  get saidAgentsGoOn() { return !!this.saved.saidAgentsGoOn; }
  agentsGoOnSaid() { this.saved.saidAgentsGoOn = true; writePrivate(this.file, this.saved); }
  /** Back to the checkout this app was built from. */
  useBuild() { this.choose({}); }
}

/**
 * The checkout an app from before the built-in LM was running on this Mac: the one the hosts of its
 * projects still run from, else the one the `lm` command points at. `commands` are the running
 * processes' command lines, `ports` the host ports of the app's own projects, `links` the resolved
 * paths of `lm` and `loxomi` on the PATH.
 */
export function earlierCheckout(commands: string[], ports: Set<number>, links: string[], valid = isCheckout): string | undefined {
  const count = new Map<string, number>();
  for (const line of commands) {
    const host = hostProcess(line);
    if (host && ports.has(host.port)) count.set(host.root, (count.get(host.root) ?? 0) + 1);
  }
  const running = [...count].sort((a, b) => b[1] - a[1]).map(([root]) => root);
  const linked = links.filter(l => l.endsWith("/loxomi")).map(l => l.slice(0, -"/loxomi".length));
  return [...running, ...linked].find(valid);
}

// The app's own settings, kept beside its project list in the app's data folder. The LM checkout
// defaults to the repository the app was built from (recorded in build-info.json at build time),
// so the hosts it starts run the same LM code as `lm` in a terminal.
import { readJson, writePrivate } from "./files";
import { DEFAULT_PORT } from "./webServer";

export type BuildInfo = { lmRoot: string; commit: string; builtAt: string; version: string };
export type SavedSettings = { lmRoot?: string };

export class Settings {
  private saved: SavedSettings;
  constructor(private file: string, private build: BuildInfo, private env: NodeJS.ProcessEnv = process.env) {
    const s = readJson(file);
    this.saved = s && typeof s === "object" && !Array.isArray(s) ? s as SavedSettings : {};
  }
  /** LM_DESKTOP_LM_ROOT (tests) wins, then the owner's choice, then the build's checkout. */
  get lmRoot() { return this.env.LM_DESKTOP_LM_ROOT || this.saved.lmRoot || this.build.lmRoot; }
  get lmRootSource(): "environment" | "settings" | "build" {
    return this.env.LM_DESKTOP_LM_ROOT ? "environment" : this.saved.lmRoot ? "settings" : "build";
  }
  get port() {
    const p = Number(this.env.LM_DESKTOP_PORT);
    return Number.isInteger(p) && p > 1024 && p < 65000 && p !== 3410 ? p : DEFAULT_PORT;
  }
  get buildInfo() { return this.build; }
  setLmRoot(root: string | undefined) {
    this.saved = { ...this.saved, lmRoot: root || undefined };
    if (!root) delete this.saved.lmRoot;
    writePrivate(this.file, this.saved);
  }
}

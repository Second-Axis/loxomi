// The projects on this Mac the app knows, most recent first. The same list, as the web app's
// LM_PROJECTS_FILE ({ display name: absolute path }), is what its workspace picker shows, so every
// local window can switch to any of them. On first run the list starts from the one `lm web start`
// keeps, so projects already in use appear without opening them again.
//
// Remote projects that are open right now are in that file too, as
// "<project> — <machine>": { machine, path } (contract RemoteProjectEntry). The web app reaches their
// hosts through the machine's link, so an entry is there only while its `machines connect` runs; it is
// never saved in projects.json.
import { existsSync, realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { projectId, readJson, writePrivate } from "./files";

export type LocalProject = { id: string; path: string; name: string; openedAt: number };
export type RemoteProjectEntry = { machine: string; path: string };
type Saved = { version: 1; projects: { path: string; openedAt: number }[] };

export const MAX_RECENT = 20;

export class Projects {
  private items: { path: string; openedAt: number }[] = [];
  /** Open remote projects, by link key: the wanted display name and the entry. */
  private remote = new Map<string, { name: string; entry: RemoteProjectEntry; listed?: string }>();

  /** `file` is the app's own list; `webFile` the web app's copy; `lmHome` holds the CLI's `web/projects.json`. */
  constructor(private file: string, private webFile: string, lmHome?: string) {
    const saved = readJson(file) as Saved | undefined;
    if (saved?.version === 1 && Array.isArray(saved.projects)) {
      this.items = saved.projects.filter(p => typeof p?.path === "string" && isAbsolute(p.path)
        && Number.isFinite(p.openedAt)).map(p => ({ path: resolve(p.path), openedAt: p.openedAt }));
    } else if (lmHome) {
      const listed = readJson(join(lmHome, "web", "projects.json"));
      if (listed && typeof listed === "object" && !Array.isArray(listed))
        this.items = Object.values(listed).filter((p): p is string => typeof p === "string" && isAbsolute(p) && isDir(p))
          .map((path, i) => ({ path: realpathSync(path), openedAt: -i }));
    }
    this.dedupe();
    this.save();
  }

  list(): LocalProject[] {
    const names = displayNames(this.items.map(p => p.path));
    return this.items.map(p => ({ id: projectId(p.path), path: p.path, name: names.get(p.path)!, openedAt: p.openedAt }));
  }

  find(id: string) { return this.list().find(p => p.id === id); }

  /** Put a project first (opening it again moves it up). Throws for anything but an existing directory. */
  add(path: string, now = Date.now()): LocalProject {
    if (!isAbsolute(path) || !isDir(path)) throw new Error("Choose an existing folder.");
    // The host names a project by its working directory as the OS reports it, so symlinks are resolved
    // (/tmp/x is /private/tmp/x), or the app and the host would compute different ids.
    const real = realpathSync(path);
    this.items = [{ path: real, openedAt: now }, ...this.items.filter(p => p.path !== real)].slice(0, MAX_RECENT);
    this.save();
    return this.list()[0]!;
  }

  remove(id: string) {
    this.items = this.items.filter(p => projectId(p.path) !== id);
    this.save();
  }

  /**
   * List an open remote project in the web app's file (or drop it with undefined). Returns the name
   * it is listed under: "<project> — <machine>", with a number added if that name is taken.
   */
  setRemote(key: string, value?: { project: string; machineName: string; entry: RemoteProjectEntry }): string | undefined {
    if (!value) { if (this.remote.delete(key)) this.save(); return undefined; }
    this.remote.set(key, { name: value.project + " — " + value.machineName, entry: { machine: value.entry.machine, path: value.entry.path },
      ...(this.remote.get(key)?.listed ? { listed: this.remote.get(key)!.listed } : {}) });
    return this.save().get(key);
  }

  private dedupe() {
    const seen = new Set<string>();
    this.items = this.items.filter(p => !seen.has(p.path) && (seen.add(p.path), true))
      .sort((a, b) => b.openedAt - a.openedAt).slice(0, MAX_RECENT);
  }

  private save() {
    writePrivate(this.file, { version: 1, projects: this.items } satisfies Saved);
    const web: Record<string, string | RemoteProjectEntry> = {};
    for (const p of this.list()) web[p.name] = p.path;
    const names = new Map<string, string>();
    for (const [key, r] of this.remote) {
      // A listed project keeps its name while it stays open, even when another one closes.
      let name = r.listed && !(r.listed in web) ? r.listed : r.name;
      for (let n = 2; name in web; n++) name = r.name + " " + n;
      r.listed = name;
      web[name] = r.entry;
      names.set(key, name);
    }
    writePrivate(this.webFile, web);
    return names;
  }
}

function isDir(path: string) {
  try { return existsSync(path) && statSync(path).isDirectory(); } catch { return false; }
}

/** Folder names, with enough of the parent path added to tell two same-named folders apart. */
export function displayNames(paths: string[]): Map<string, string> {
  const out = new Map<string, string>();
  const groups = new Map<string, string[]>();
  for (const p of paths) groups.set(basename(p) || p, [...(groups.get(basename(p) || p) ?? []), p]);
  for (const [name, group] of groups) {
    if (group.length === 1) { out.set(group[0]!, name); continue; }
    for (const p of group) {
      const parts = p.split("/").filter(Boolean);
      let depth = 2;
      const label = (d: number) => parts.slice(-d).join("/");
      while (depth < parts.length && group.some(o => o !== p && o.split("/").filter(Boolean).slice(-depth).join("/") === label(depth))) depth++;
      out.set(p, name + " — " + label(depth).split("/").slice(0, -1).join("/"));
    }
  }
  // Two paths can still collide only if one is a prefix-equal twin; fall back to the full path.
  const used = new Set<string>();
  for (const p of paths) {
    let n = out.get(p)!;
    if (used.has(n)) n = p;
    used.add(n);
    out.set(p, n);
  }
  return out;
}

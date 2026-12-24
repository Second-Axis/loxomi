// The teams this Mac joined (task 993). The app's web server joins, leaves and talks to the team's relay; it keeps one file
// per team in this folder (apps/factory-ui/lib/team/store.ts). The app only reads them: for Home, for window titles, and so
// that a folder which is the team's project doesn't get a factory of its own here.
import { mkdirSync, statSync, watch, type FSWatcher } from "node:fs";
import { join } from "node:path";
import { remotesOf, sameProject } from "../../factory-ui/lib/team/checkout";
import { records } from "../../factory-ui/lib/team/store";

export type TeamView = { id: string; name: string; owner: string; /** Why it can't be used any more. */ ended?: string };

export class Teams {
  private watcher?: FSWatcher;
  private timer?: ReturnType<typeof setTimeout>;
  constructor(readonly dir: string) {}

  list(): TeamView[] {
    return records(this.dir).map(r => ({ id: r.joined.project.id, name: r.joined.project.name, owner: r.joined.owner.name, ...(r.ended ? { ended: r.ended.message } : {}) }));
  }
  find(id: string) { return this.list().find(t => t.id === id); }

  /** The team whose project this folder is a checkout of: the folder the teammate chose for it, or one with a Git remote of
   *  the owner's. A team that ended has no claim on the folder. */
  forFolder(path: string): TeamView | undefined {
    const active = records(this.dir).filter(r => !r.ended);
    if (!active.length) return;
    const remotes = remotesOf(path);
    const r = active.find(r => r.joined.folder && (path === r.joined.folder || path.startsWith(r.joined.folder + "/")))
      ?? active.find(r => sameProject(r.joined.project.remotes, remotes));
    return r && this.find(r.joined.project.id);
  }

  /** changed: a team was joined, left or ended. returned: Google sent the person back from the browser. */
  watch(changed: () => void, returned: () => void) {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const back = () => statSync(join(this.dir, "returned"), { throwIfNoEntry: false })?.mtimeMs ?? 0;
    let last = back();
    this.watcher = watch(this.dir, () => {
      clearTimeout(this.timer);
      this.timer = setTimeout(() => {
        const now = back();
        if (now !== last) { last = now; returned(); }
        changed();
      }, 50);
    });
    this.watcher.on("error", () => {});
  }
  stop() { clearTimeout(this.timer); this.watcher?.close(); }
}

import { Database } from "bun:sqlite";
import {
  copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync,
  readFileSync, renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { Ledger } from "@secondaxis/core";
import { privateDir } from "./accounts";
import { lockAgentDirectory, workspaceId } from "./agentStore";
import { agentSessions, location } from "./roles";

const usage = "Usage: lm agents reset --all [--yes]";
export function resetOptions(args: string[]) {
  if (args[0] !== "--all" || args.length > 2 || (args.length === 2 && args[1] !== "--yes"))
    throw new Error(usage);
  return { yes: args[1] === "--yes" };
}

// A host can be interrupted between saving a worker and publishing its
// directory. Include both sources, including pre-roster installations.
function sessionIds(dbFile: string, server: string) {
  const ids = new Set<string>();
  function add(id: unknown) {
    if (typeof id !== "string" || !id) throw new Error("Invalid agent session ID.");
    ids.add(id);
  }
  if (existsSync(dbFile)) {
    const db = new Database(dbFile, { readonly: true });
    try {
      for (const row of db.query<{ profile: string }, []>("SELECT profile FROM profiles").all())
        add(JSON.parse(row.profile).session);
    } finally {
      db.close();
    }
  }
  if (existsSync(server)) {
    const directory = JSON.parse(readFileSync(server, "utf8"));
    for (const id of Object.values(directory.sessions)) add(id);
  }
  return ids;
}

// Validate before contacting the host and again before moving files. A link
// must not silently redirect shutdown or reset to a different workspace.
export function resetPaths(root: string, cwd: string) {
  const workspace = workspaceId(cwd);
  const dir = join(root, "agents", workspace);
  const server = location(cwd, root);
  const dbFile = join(dir, "agents.db");
  const backups = join(root, "backups", "agents", workspace);
  for (const path of [
    join(root, "agents"), dir, dbFile, join(dir, "host.db"), join(root, "servers"), server,
    join(root, "sessions.db"), join(root, "backups"), join(root, "backups", "agents"), backups,
  ]) {
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink())
      throw new Error("Cannot reset through a symbolic link: " + path);
  }
  return { workspace, dir, server, dbFile, backups };
}

// The caller stops the host first. Never move the lock or the shared ledger.
export function resetAgents(root: string, cwd: string) {
  const { workspace, dir, server, dbFile, backups } = resetPaths(root, cwd);
  if (!existsSync(dir) && !existsSync(server)) return null;
  const lock = lockAgentDirectory(privateDir(dir));
  try {
    const entries = readdirSync(dir).filter(name => !/^host\.db(?:-journal|-shm|-wal)?$/.test(name));
    if (!entries.length && !existsSync(server)) return null;
    const ids = sessionIds(dbFile, server);
    const other = agentSessions(root, cwd);
    for (const id of ids) {
      if (other.has(id)) throw new Error("An agent session is also registered in a different workspace. Reset cancelled.");
    }

    const parent = privateDir(backups);
    const backup = mkdtempSync(join(parent, new Date().toISOString().replaceAll(":", "-") + "-"));
    const saved = join(backup, "agents");
    mkdirSync(saved, { mode: 0o700 });
    const manifest = JSON.stringify({ workspace, sessions: [...ids] }) + "\n";
    writeFileSync(join(backup, "manifest.json"), manifest, { flag: "wx", mode: 0o600 });

    // Keep the original binding in place until the ledger commit. Otherwise
    // a crash mid-reset could make a worker chat resumable as a plain chat.
    const published = existsSync(server);
    if (published) copyFileSync(server, join(backup, "server.json"));
    const marker = join(dir, "reset.pending");
    const moved: [string, string][] = [];
    const move = (src: string, dest: string) => {
      renameSync(src, dest);
      moved.push([src, dest]);
    };
    const ledger = new Ledger(join(root, "sessions.db"));
    try {
      writeFileSync(marker, backup + "\n", { flag: "wx", mode: 0o600 });
      try {
        for (const name of entries) move(join(dir, name), join(saved, name));
        ledger.archiveSessions(ids);
      } catch (error) {
        // A failed transaction retires no chats. Restore the original files
        // before allowing a new host to start.
        try {
          for (const [src, dest] of moved.reverse()) renameSync(dest, src);
          unlinkSync(marker);
        } catch {
          throw new Error("Reset interrupted. Check the private backup at " + backup + " before restarting.");
        }
        throw error;
      }
      try {
        if (published) unlinkSync(server);
        unlinkSync(marker);
      } catch {
        throw new Error("Chats archived. Could not finish reset. Check " + marker + " and the backup at " + backup);
      }
      return { backup, sessions: ids.size };
    } finally {
      ledger.close();
    }
  } finally {
    lock.close();
  }
}

// The teams this Mac joined: one private file each, in the folder LM.app names. No token is in them (keys.ts). Without that
// folder, as in `lm web`, there are no teams.
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { GoogleClient } from "./google";
import { pageOrigin } from "./invite";
import type { Joined } from "./types";

export type TeamRecord = {
  version: 1;
  /** The address of the team's page, which is also the Origin of every request, and what its config.js said. */
  page: string; relay: string; client: GoogleClient;
  workspace: string;
  /** The Google account that joined. */
  email: string; sub: string;
  joined: Joined;
  joinedAt: string;
  /** The owner's host said that this person isn't a member any more, or their pairing ended. */
  ended?: { at: string; message: string };
};

const ID = /^[0-9a-f]{64}$/;
const folder = () => { const dir = process.env.LM_TEAMS_DIR; return dir && isAbsolute(dir) ? dir : undefined; };
/** Apart from every id of a local folder or a machine's project (projects.ts). */
export const teamId = (page: string, workspace: string) => createHash("sha256").update("lm-team\n" + page + "\n" + workspace).digest("hex");

/** dir: LM.app's main process, which reads the folder that it names for its web server. */
export function record(id: string, dir = folder()): TeamRecord | undefined {
  if (!dir || !ID.test(id)) return;
  try {
    const path = join(dir, id + ".json"), info = statSync(path);
    if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0 || info.size > 262_144) return;
    const r = JSON.parse(readFileSync(path, "utf8")) as TeamRecord;
    return r.version === 1 && pageOrigin(r.page) && pageOrigin(r.relay) && typeof r.client?.id === "string"
      && typeof r.joined?.factory?.id === "string" && r.joined.project?.id === id && Array.isArray(r.joined.project.remotes) ? r : undefined;
  } catch { return; }
}

export const canJoin = () => !!folder();
export function save(r: TeamRecord) {
  const dir = folder();
  if (!dir) throw new Error("Teams are joined in LM.app.");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const path = join(dir, r.joined.project.id + ".json"), tmp = path + "." + randomBytes(4).toString("hex") + ".tmp";
  writeFileSync(tmp, JSON.stringify(r, null, 2) + "\n", { mode: 0o600, flag: "wx" });
  renameSync(tmp, path);
}
export function forget(id: string) { const dir = folder(); if (dir && ID.test(id)) rmSync(join(dir, id + ".json"), { force: true }); }

/** Every team in the project list, the ones that ended too: their window says why. First joined first. */
export function records(dir = folder()): TeamRecord[] {
  if (!dir) return [];
  let names: string[];
  try { names = readdirSync(dir); } catch { return []; }
  return names.flatMap(name => (name.endsWith(".json") && record(name.slice(0, -5), dir)) || [])
    .sort((a, b) => a.joinedAt.localeCompare(b.joinedAt));
}

/** The team behind a project of the list. null: not a team's project, left, or ended. */
export function joined(projectId: string): Joined | null {
  const r = record(projectId);
  return r && !r.ended ? r.joined : null;
}

/** Keeps where the teammate has the project on this Mac. LM.app then opens the team's project for that folder. */
export function setFolder(projectId: string, path: string): Joined {
  const r = record(projectId);
  if (!r || r.ended) throw new Error("This Mac isn't in that team.");
  if (!isAbsolute(path) || !statSync(path, { throwIfNoEntry: false })?.isDirectory()) throw new Error("Choose an existing folder.");
  const next = { ...r, joined: { ...r.joined, folder: realpathSync(path) } };
  save(next);
  return next.joined;
}

/** LM.app watches the folder: this file changes when Google sends the person back, so the app can come forward. */
export function markReturned() {
  const dir = folder();
  if (!dir) return;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "returned"), String(Date.now()), { mode: 0o600 });
}

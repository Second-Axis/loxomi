// Home-machine helpers for the connector.
import { constants, readFileSync, statSync } from "node:fs";
import { open, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { validLoopback } from "./settings";

export const remoteDir = () => join(homedir(), ".loxomi", "remote");

export function privateText(path: string): string {
  const st = statSync(path);
  if (!st.isFile() || (st.mode & 0o077) !== 0 || st.uid !== process.getuid?.()) throw new Error(`${path} must be a 0600 file owned by you`);
  return readFileSync(path, "utf8").trim();
}

/** Returns only the loopback base from lm's registration. The owner token is
 *  parsed along with the rest of the file and then discarded: it is never returned or used. */
export async function baseFor(workspace: string, root = join(homedir(), ".loxomi", "servers")): Promise<string> {
  if (!/^[0-9a-f]{64}$/.test(workspace)) throw new Error("bad workspace id");
  const f = await open(join(root, workspace + ".json"), constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const st = await f.stat();
    if (!st.isFile() || st.uid !== process.getuid?.() || (st.mode & 0o077) !== 0 || st.size > 1_048_576) throw new Error("bad registration");
    return validLoopback((JSON.parse(await f.readFile("utf8")) as { base?: unknown }).base);
  } finally { await f.close(); }
}

/** The project whose workspace id starts with these 16 characters, among those LM runs on this machine now. */
export async function workspaceStarting(start: string, root = join(homedir(), ".loxomi", "servers")): Promise<string | null> {
  if (!/^[0-9a-f]{16}$/.test(start)) return null;
  const found = (await readdir(root).catch(() => [])).flatMap(f => /^([0-9a-f]{64})\.json$/.exec(f)?.[1] ?? []).filter(id => id.startsWith(start));
  return found.length === 1 ? found[0]! : null;
}

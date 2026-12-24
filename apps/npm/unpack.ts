// Copies this version of LM out of the npm package to ~/.loxomi/npm/<id> and removes the versions nothing
// uses any more. The `lm` command runs it with the package's Bun when the copy isn't there yet:
//
//   bun unpack.js <package>/lm ~/.loxomi/npm
//
// A copy appears whole, by rename, also when several `lm` commands start at once.
import { spawnSync } from "node:child_process";
import { copyFileSync, chmodSync, constants, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { BuiltinLm, readBundle } from "../desktop/src/builtin";
import { privateDir } from "../desktop/src/files";

/** npm packages can't hold links, so the build lists the tree's links here (build.ts). */
export const LINKS = "links.json";

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; } };

export async function unpack(shipped: string, versions: string, bun = process.execPath): Promise<string> {
  const lm = new BuiltinLm(shipped, versions);
  if (!lm.bundle || !lm.root) throw new Error("this install is incomplete. Run: npm install -g loxomi");
  if (lm.isReady) return lm.root;
  privateDir(dirname(versions));
  privateDir(versions);
  for (const name of readdirSync(versions)) {
    const pid = /^\.copy-(\d+)$/.exec(name)?.[1];
    if (pid && !alive(Number(pid))) rmSync(join(versions, name), { recursive: true, force: true });
  }
  const partial = join(versions, ".copy-" + process.pid);
  try {
    // -c clones on APFS: no time and no extra space. On another volume cp copies.
    const cp = spawnSync("/bin/cp", ["-cR", shipped, partial], { encoding: "utf8" });
    if (cp.status !== 0) throw new Error(/No space left/i.test(cp.stderr) ? "this Mac's disk is full." : cp.stderr.trim().split("\n").at(-1) || "cp failed.");
    for (const [path, target] of Object.entries(JSON.parse(readFileSync(join(shipped, LINKS), "utf8")) as Record<string, string>)) {
      mkdirSync(dirname(join(partial, path)), { recursive: true });
      symlinkSync(target, join(partial, path));
    }
    mkdirSync(join(partial, "bin"));
    copyFileSync(bun, join(partial, "bin", "bun"), constants.COPYFILE_FICLONE);
    chmodSync(join(partial, "bin", "bun"), 0o755);
    if (readBundle(partial)?.id !== lm.bundle.id) throw new Error("the copy is not complete.");
    try { renameSync(partial, lm.root); }
    catch (e) {
      // Another `lm` was faster, or a folder without a whole copy is in the way.
      if (!lm.isReady) { rmSync(lm.root, { recursive: true, force: true }); renameSync(partial, lm.root); }
      else if (!["ENOTEMPTY", "EEXIST"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e;
    }
  } finally { rmSync(partial, { recursive: true, force: true }); }
  await lm.prune();
  return lm.root;
}

if (import.meta.main) {
  const [shipped, versions] = process.argv.slice(2);
  try { await unpack(shipped!, versions!); }
  catch (e) { console.error("lm: couldn't unpack LM in " + versions + ": " + (e as Error).message); process.exit(1); }
}

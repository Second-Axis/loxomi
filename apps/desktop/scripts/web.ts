// The LM web app as LM.app (build.ts) and the npm package (scripts/npm/build.ts) ship it: apps/factory-ui
// built as a Next.js standalone server. It is built in a scratch copy, never in apps/factory-ui, so a
// running `next dev` or `lm web start` there is untouched.
import { $ } from "bun";
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { forbiddenIn } from "./notices";

/** Build HEAD's web app (or, with `workingTree`, uncommitted files too) into `out`. `copy` is the scratch copy, kept
 *  afterwards: its full install has the license texts (notices.ts) and builds the remote access page (bundle-lm.ts). */
export async function buildWeb(o: { repo: string; copy: string; out: string; workingTree?: boolean }) {
  const { repo, copy, out } = o, ui = join(repo, "apps", "factory-ui");
  rmSync(copy, { recursive: true, force: true });
  mkdirSync(copy, { recursive: true });
  if (o.workingTree) {
    for (const name of readdirSync(ui)) {
      if ([".next", "node_modules", "tests", "next-env.d.ts"].includes(name) || name.startsWith(".env") || name.endsWith(".tsbuildinfo")) continue;
      cpSync(join(ui, name), join(copy, name), { recursive: true });
    }
  } else {
    await $`git -C ${repo} archive --format=tar HEAD apps/factory-ui | tar -x -C ${copy} --strip-components=2 --exclude=apps/factory-ui/tests`;
  }
  // The copy is inside a folder that Git ignores, where Tailwind doesn't apply .gitignore and reads the whole of node_modules
  // and Next's cache for class names, which takes minutes. As a repository of its own it reads only the app's sources.
  mkdirSync(join(copy, ".git"));
  // APFS clone: instant and takes no extra space. The copy's own dependencies, so file tracing stays inside it.
  await $`cp -cR ${join(ui, "node_modules")} ${join(copy, "node_modules")}`;
  await $`./node_modules/.bin/next build --webpack`.cwd(copy).env({
    PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", NEXT_TELEMETRY_DISABLED: "1", FACTORY_STANDALONE: "1",
    ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
  });
  const standalone = join(copy, ".next", "standalone");
  if (!existsSync(join(standalone, "server.js"))) throw new Error("next build gave no standalone server.js");
  rmSync(out, { recursive: true, force: true });
  cpSync(standalone, out, { recursive: true, verbatimSymlinks: false, dereference: true });
  cpSync(join(copy, ".next", "static"), join(out, ".next", "static"), { recursive: true });
  cpSync(join(copy, "public"), join(out, "public"), { recursive: true });
  // Never ship env files or a project list from the build machine.
  for (const name of readdirSync(out)) if (name.startsWith(".env")) rmSync(join(out, name));
}

/** sharp's libvips is LGPL-3.0-or-later, which LM's license can't carry (next.config.mjs keeps it out). */
export function noForbidden(web: string) {
  const forbidden = forbiddenIn(web);
  if (forbidden.length) throw new Error("The web app must not ship sharp or libvips. Found: " + forbidden.join(", "));
}

// The LM that LM.app ships (LM.app/Contents/Resources/lm): the host code of one commit, its runtime
// packages and a Bun to run them, so the app needs no checkout, no Bun and no network to start a host.
//
//   lm/loxomi            launcher, same path and arguments as a checkout's (src/lm.ts launcher())
//   lm/bin/bun           Bun's own release binary, unmodified and with its own signature
//   lm/packages, templates, apps/factory-ui/lib, node_modules
//   lm/packages/remote/prebuilt   the hosted page of `lm remote local`, which a checkout builds from the web app
//   lm/lm-source.tar     the same commit's sources, for setting LM up on an SSH machine
//   lm/.lm-commit        that commit
//   lm/bundle.json       { id, commit, bun }: id names this exact content (src/runtime.ts)
//
// The files come from the commit, never from the working tree, and the packages from bun.lock.
import { $ } from "bun";
import { createHash } from "node:crypto";
import {
  chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { join, relative } from "node:path";
import { packageDirs, readPkg, type Pkg } from "./notices";

/** The Bun release LM.app ships. Checksums are from that release's SHASUMS256.txt. A new version also needs
 *  licenses/bun/ checked against its LICENSE.md. */
export const BUN = {
  version: "1.3.14",
  zips: {
    arm64: { name: "bun-darwin-aarch64", sha256: "d8b96221828ad6f97ac7ac0ab7e95872341af763001e8803e8267652c2652620" },
    x64: { name: "bun-darwin-x64", sha256: "4183df3374623e5bab315c547cfa0974533cd457d86b73b639f7a87974cd6633" },
  },
} as const;

/** What the host reads at run time, and what an SSH machine needs to install it. Tests and the demo packages'
 *  code stay out; the demos' package.json files stay for the frozen lockfile. apps/desktop/package.json holds the version. */
const SOURCES = ["package.json", "bun.lock", "loxomi", "LICENSE", "THIRD_PARTY_NOTICES.md", "packages", "templates",
  "apps/factory-ui/lib", "apps/desktop/package.json", ...["packages/*/test/**", "packages/mcp-mocks/src/**", "packages/todo-api/src/**", "packages/todo-ui/**"].map(p => ":(exclude,glob)" + p)];

/** "All rights reserved" packages. LM depends on none since task 1297; one that comes back with an update never ships. */
export const NOT_SHIPPED = /^@anthropic-ai\/claude-agent-sdk(-.+)?$/;
/** Licenses that allow shipping a copy with its notice. Anything else stops the build. */
export const REDISTRIBUTABLE = /^(MIT|MIT-0|ISC|0BSD|BSD-2-Clause|BSD-3-Clause|Apache-2\.0|BlueOak-1\.0\.0|Unlicense|CC0-1\.0|Python-2\.0)$/;

export function redistributable(license: string) {
  const l = license.replace(/[()]/g, "").trim();
  if (!l) return false;
  return l.split(/\s+OR\s+/i).some(option => option.split(/\s+AND\s+/i).every(part => REDISTRIBUTABLE.test(part.trim())));
}

const LAUNCHER = `#!/bin/zsh -f
# LM's launcher inside LM.app: the app's own Bun and packages, never ones on this Mac.
set -eu
umask 077
export LOXOMI_COMMAND=lm
main=main.ts
if [[ \${1-} == (--version|-v) ]]; then main=version.ts; fi
exec "\${0:A:h}/bin/bun" --no-env-file "\${0:A:h}/packages/cli/src/$main" "$@"
`;

async function pinnedBun(cache: string, arch: "arm64" | "x64") {
  const { name, sha256 } = BUN.zips[arch];
  const dir = join(cache, "bun-" + BUN.version), zip = join(dir, name + ".zip"), out = join(dir, name, "bun");
  const good = () => existsSync(zip) && createHash("sha256").update(readFileSync(zip)).digest("hex") === sha256;
  if (!good()) {
    mkdirSync(dir, { recursive: true });
    const url = `https://github.com/oven-sh/bun/releases/download/bun-v${BUN.version}/${name}.zip`;
    console.log("  downloading " + url);
    const r = await fetch(url);
    if (!r.ok) throw new Error(`Couldn't download Bun ${BUN.version}: ${url} answered ${r.status}`);
    writeFileSync(zip + ".part", new Uint8Array(await r.arrayBuffer()));
    renameSync(zip + ".part", zip);
    if (!good()) { rmSync(zip); throw new Error("The Bun download doesn't match the pinned SHA-256."); }
  }
  rmSync(join(dir, name), { recursive: true, force: true });
  await $`ditto -xk ${zip} ${dir}`;
  chmodSync(out, 0o755);
  return out;
}

/** Drop what no host reads: type declarations, source maps, bin links and the packages LM may not ship. */
function prune(nodeModules: string) {
  for (const dir of packageDirs(nodeModules).values()) {
    const name = readPkg(dir)?.name ?? "";
    if (NOT_SHIPPED.test(name)) rmSync(dir, { recursive: true, force: true });
  }
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name), s = lstatSync(p);
      if (s.isSymbolicLink()) continue;
      if (s.isDirectory()) { if (name === ".bin" || name === ".cache") rmSync(p, { recursive: true }); else walk(p); }
      else if (/\.d\.[cm]?ts$|\.map$|\.tsbuildinfo$/.test(name)) rmSync(p);
    }
  };
  walk(nodeModules);
}

/** One hash over every path, mode, link and byte, so a rebuilt bundle with the same content keeps its id. */
export function contentHash(dir: string) {
  const hash = createHash("sha256");
  const walk = (d: string) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name), s = lstatSync(p);
      if (s.isDirectory()) { walk(p); continue; }
      hash.update(relative(dir, p) + "\0" + (s.isSymbolicLink() ? "l" : s.mode & 0o111 ? "x" : "f") + "\0");
      hash.update(s.isSymbolicLink() ? readlinkSync(p) : readFileSync(p));
      hash.update("\0");
    }
  };
  walk(dir);
  return hash.digest("hex");
}

/** The npm packages in a bundle, LM's own workspace packages (links) left out. */
export function bundledPackages(nodeModules: string): Pkg[] {
  return [...packageDirs(nodeModules)].filter(([, dir]) => !lstatSync(dir).isSymbolicLink())
    .map(([, dir]) => readPkg(dir)!).sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
}

export type Bundle = { dir: string; id: string; packages: Pkg[] };

/** The page `lm remote local` serves, built from `ui`: the commit's apps/factory-ui with its packages installed.
 *  It holds no configuration; packages/remote/scripts/build-web.mjs adds that on the person's Mac. */
async function prebuiltPage(out: string, ui: string) {
  const remote = join(out, "packages", "remote"), page = join(remote, "prebuilt");
  mkdirSync(page);
  await $`${process.execPath} ${join(remote, "scripts", "bundle-hosted.ts")} ${ui} ${page}`.quiet();
  for (const logo of ["loxomi-l-black.png", "loxomi-l-white.png"]) copyFileSync(join(ui, "public", logo), join(page, logo));
  for (const file of ["app.js", "app.css", "THIRD_PARTY_NOTICES.txt"]) if (!existsSync(join(page, file))) throw new Error("The remote access page has no " + file);
}

/** Build the bundle for `commit` of `repo` in `out`. `ui` is that commit's web app with its packages (web.ts). */
export async function bundleLm(o: { repo: string; commit: string; out: string; cache: string; arch: "arm64" | "x64"; ui: string }): Promise<Bundle> {
  const { repo, commit, out } = o;
  rmSync(out, { recursive: true, force: true });
  mkdirSync(join(out, "bin"), { recursive: true });
  await $`git -C ${repo} archive --format=tar -o ${join(out, "lm-source.tar")} ${commit} -- ${SOURCES}`;
  await $`tar -xf ${join(out, "lm-source.tar")} -C ${out}`;
  const extra = readdirSync(join(out, "packages")).filter(n => existsSync(join(out, "packages", n, "test")));
  if (extra.length) throw new Error("Tests must not ship in LM.app: " + extra.join(", "));
  writeFileSync(join(out, ".lm-commit"), commit + "\n");

  await prebuiltPage(out, o.ui);

  const bun = join(out, "bin", "bun");
  await $`ditto ${await pinnedBun(o.cache, o.arch)} ${bun}`;
  if (o.arch === process.arch && (await $`${bun} --version`.text()).trim() !== BUN.version) throw new Error("The bundled Bun isn't " + BUN.version);

  // The lockfile's production packages in one flat tree. No install script runs.
  await $`${o.arch === process.arch ? bun : process.execPath} install --production --frozen-lockfile --linker hoisted --ignore-scripts`.cwd(out).quiet();
  const nodeModules = join(out, "node_modules");
  prune(nodeModules);
  // bun may leave per-package node_modules for a version that differs from the hoisted one: prune those too.
  for (const name of readdirSync(join(out, "packages"))) {
    const own = join(out, "packages", name, "node_modules");
    if (existsSync(own)) prune(own);
  }

  const packages = [nodeModules, ...readdirSync(join(out, "packages")).map(n => join(out, "packages", n, "node_modules")).filter(p => existsSync(p))]
    .flatMap(bundledPackages);
  const refused = packages.filter(p => !redistributable(p.license));
  if (refused.length) throw new Error("LM.app can't ship these packages under their licenses: "
    + refused.map(p => `${p.name}@${p.version} (${p.license || "none declared"})`).join(", "));

  writeFileSync(join(out, "loxomi"), LAUNCHER, { mode: 0o755 });
  chmodSync(join(out, "loxomi"), 0o755);
  const id = commit.slice(0, 12) + "-" + contentHash(out).slice(0, 12);
  writeFileSync(join(out, "bundle.json"), JSON.stringify({ id, commit, bun: BUN.version }, null, 2) + "\n");
  return { dir: out, id, packages };
}

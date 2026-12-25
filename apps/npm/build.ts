// Builds the npm package `loxomi` from this checkout's HEAD: LM's command, hosts, web app and remote access.
//
//   bun apps/npm/build.ts                    out/loxomi-<version>.tgz, for `npm publish`
//   bun apps/npm/build.ts --test-update X    also out/loxomi-X.tgz: the same LM under a higher version number, for
//                                            test/e2e.ts. Never publish that one.
//
// The package holds the same LM tree as LM.app (apps/desktop/scripts/bundle-lm.ts) with three differences:
//   - Bun is not in it. npm installs Bun's own package, the same binary, which needs no install script.
//   - The web app is in it (lm/web), and Node.js runs it. LM.app has its own copy.
//   - npm packages can't hold links, so lm/links.json lists them and unpack.ts makes them again.
// Claude Code and the Claude Agent SDK are "All rights reserved". They are neither in the package nor among
// its dependencies: the SDK would bring a 320 MB program that LM never runs.
// There are no install scripts. The first `lm` command unpacks the version (lm, unpack.ts).
// The web app is built in a temporary folder outside the home folder, because Next writes that path into it.
import { $ } from "bun";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";
import { BUN, bundleLm, contentHash, NOT_SHIPPED } from "../desktop/scripts/bundle-lm";
import { thirdPartyNotices } from "../desktop/scripts/notices";
import { buildWeb, noForbidden } from "../desktop/scripts/web";
import { LINKS } from "./unpack";

const args = process.argv.slice(2);
const here = import.meta.dir, repo = resolve(here, "../.."), build = join(here, "build"), out = join(here, "out");
/** LM.app and the npm package always have the same version. */
const version = JSON.parse(readFileSync(join(repo, "apps/desktop/package.json"), "utf8")).version as string;
const testUpdate = args.includes("--test-update") ? args[args.indexOf("--test-update") + 1] ?? "" : undefined;
for (const v of [version, ...(testUpdate === undefined ? [] : [testUpdate])]) if (!/^\d+\.\d+\.\d+$/.test(v)) throw new Error("Not a version: " + v);
const BUN_PACKAGE = "@oven/bun-darwin-aarch64";
const commit = (await $`git -C ${repo} rev-parse HEAD`.text()).trim();
const step = (text: string) => console.log("▸ " + text);

const temp = realpathSync(mkdtempSync("/tmp/lm-npm-"));
process.on("exit", () => rmSync(temp, { recursive: true, force: true }));
const web = join(build, "web"), ui = join(temp, "factory-ui"), lm = join(build, "lm");
if (!existsSync(join(repo, "apps/factory-ui/node_modules/next/package.json")))
  throw new Error("The web app's dependencies are missing. Run: (cd apps/factory-ui && npm ci --workspaces=false)");
step("Building the web app of " + commit.slice(0, 12));
await buildWeb({ repo, copy: ui, out: web });
noForbidden(web);
step("Assembling LM and its packages");
const { packages } = await bundleLm({ repo, commit, out: lm, cache: join(build, "cache"), arch: "arm64", ui });

step("Laying out the package");
const stage = join(build, "package"), tree = join(stage, "lm");
rmSync(stage, { recursive: true, force: true });
mkdirSync(join(stage, "bin"), { recursive: true });
await $`cp -cR ${lm} ${tree}`;
rmSync(join(tree, "bin"), { recursive: true });
rmSync(join(tree, "bundle.json"));
await $`cp -cR ${web} ${join(tree, "web")}`;
// Next renames its process to "next-server". LM finds its own processes by their command line, so this one keeps it.
writeFileSync(join(tree, "web", "start.cjs"), `Object.defineProperty(process, "title", { get: () => "lm web", set() {}, configurable: true });\nrequire("./server.js");\n`);

const files = (dir: string): string[] => readdirSync(dir).flatMap(name => {
  const p = join(dir, name);
  return lstatSync(p).isDirectory() ? files(p) : [p];
});
const links: Record<string, string> = {};
for (const p of files(tree)) {
  if (lstatSync(p).isSymbolicLink()) { links[relative(tree, p)] = readlinkSync(p); rmSync(p); }
  // npm would obey a dependency's own ignore file and leave out some of its files.
  else if (/(^|\/)\.(npm|git)ignore$/.test(p)) rmSync(p);
}
for (const [path, target] of Object.entries(links))
  if (target.startsWith("/") || relative(tree, resolve(tree, path, "..", target)).startsWith("..")) throw new Error(`The link ${path} leaves the package: ${target}`);
writeFileSync(join(tree, LINKS), JSON.stringify(links, null, 2) + "\n");
const id = commit.slice(0, 12) + "-" + contentHash(tree).slice(0, 12);
const unpack = await Bun.build({ entrypoints: [join(here, "unpack.ts")], target: "bun" });
writeFileSync(join(stage, "bin", "unpack.js"), await unpack.outputs[0]!.text());
cpSync(join(here, "README.md"), join(stage, "README.md"));
cpSync(join(repo, "LICENSE"), join(stage, "LICENSE"));
writeFileSync(join(stage, "THIRD_PARTY_NOTICES.txt"), thirdPartyNotices(web, ui, packages, "npm").text);
const github = "https://github.com/Second-Axis/loxomi";
const manifest = {
  name: "loxomi", version,
  description: "LM: a team of AI agents that works on your projects with your own Claude and Codex subscriptions. Command line, local web app and remote access.",
  keywords: ["ai", "agents", "claude-code", "codex", "orchestrator", "cli"],
  homepage: github + "#readme", bugs: github + "/issues", repository: { type: "git", url: "git+" + github + ".git" },
  license: "SEE LICENSE IN LICENSE", author: "Aakash Bhatnagar",
  bin: { lm: "bin/lm", loxomi: "bin/lm" }, files: ["bin", "lm", "LICENSE", "THIRD_PARTY_NOTICES.txt", "README.md"],
  os: ["darwin"], cpu: ["arm64"], engines: { node: ">=22" },
  dependencies: { [BUN_PACKAGE]: BUN.version },
  publishConfig: { access: "public", registry: "https://registry.npmjs.org/" },
};
const homes = files(stage).filter(p => readFileSync(p).includes(homedir() + "/")).map(p => relative(stage, p));
if (homes.length) throw new Error("These files name this computer's home folder: " + homes.join(", "));

async function pack(version: string, id: string) {
  writeFileSync(join(tree, "bundle.json"), JSON.stringify({ id, commit, bun: BUN.version, version }, null, 2) + "\n");
  writeFileSync(join(stage, "bin", "lm"), readFileSync(join(here, "lm"), "utf8").replaceAll("@ID@", id).replaceAll("@BUN@", BUN_PACKAGE).replaceAll("@VERSION@", version));
  chmodSync(join(stage, "bin", "lm"), 0o755);
  writeFileSync(join(stage, "package.json"), JSON.stringify({ ...manifest, version }, null, 2) + "\n");
  const report = JSON.parse(await $`npm pack ${stage} --json --pack-destination ${out}`.cwd(build).quiet().text());
  const packed = (Array.isArray(report) ? report[0] : Object.values(report)[0]) as { filename: string; size: number; unpackedSize: number; files: { path: string }[] };
  // npm leaves some names out without a word. Everything laid out must be in the package, and nothing else.
  const want = files(stage).map(p => relative(stage, p)).sort(), got = packed.files.map(f => f.path).sort();
  const missing = want.filter(p => !got.includes(p)), extra = got.filter(p => !want.includes(p));
  if (missing.length || extra.length) throw new Error(`npm changed the package. Left out: ${missing.slice(0, 10).join(", ") || "-"}. Added: ${extra.slice(0, 10).join(", ") || "-"}.`);
  const refused = got.filter(p => /remote\.local\.json$|(^|\/)\.env|(^|\/)\.npmrc$|\.(db|pem|key)$/.test(p) || NOT_SHIPPED.test(/node_modules\/((?:@[^/]+\/)?[^/]+)\/package\.json$/.exec(p)?.[1] ?? ""));
  if (refused.length) throw new Error("These files must not ship: " + refused.join(", "));

  const file = join(out, `loxomi-${version}.tgz`);
  if (join(out, packed.filename) !== file) throw new Error("Unexpected file name " + packed.filename);
  const mb = (n: number) => (n / 1e6).toFixed(1) + " MB";
  console.log(`✓ ${file}\n  ${got.length} files, ${mb(statSync(file).size)} packed, ${mb(packed.unpackedSize)} unpacked, LM ${id}\n  sha256 ${createHash("sha256").update(readFileSync(file)).digest("hex")}`);
}

step("Packing");
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
await pack(version, id);
// The same content under another number: only the number can make the id differ.
if (testUpdate) await pack(testUpdate, commit.slice(0, 12) + "-" + createHash("sha256").update(id + testUpdate).digest("hex").slice(0, 12));

#!/usr/bin/env node
// The first step of .github/workflows/npm-publish.yml. It stops the run, and with it the publish, unless:
//   - this is the public repository;
//   - the checked-out commit is on its main branch;
//   - for a release, the tag is v<version> and points at this commit;
//   - for a release, npm says that it doesn't have this version yet.
// The version is apps/desktop/package.json's, which the Mac app and the npm package share.
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";

export const PUBLIC_REPOSITORY = "Second-Axis/loxomi";
const REGISTRY = "https://registry.npmjs.org";

export async function check({ env = process.env, cwd = process.cwd(), get = fetch } = {}) {
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  if (env.GITHUB_REPOSITORY !== PUBLIC_REPOSITORY) throw new Error(`Only ${PUBLIC_REPOSITORY} publishes. This is ${env.GITHUB_REPOSITORY || "no GitHub repository"}.`);
  const version = JSON.parse(readFileSync(`${cwd}/apps/desktop/package.json`, "utf8")).version;
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`The version ${version} is not X.Y.Z.`);
  const head = git("rev-parse", "HEAD");
  if (env.GITHUB_EVENT_NAME === "release") {
    const tag = env.RELEASE_TAG ?? "";
    if (tag !== "v" + version) throw new Error(`The release's tag is "${tag}", and the package's version is ${version}. The tag must be v${version}.`);
    let tagged = "";
    try { tagged = git("rev-parse", "--verify", `refs/tags/${tag}^{commit}`); } catch { /* reported below */ }
    if (tagged !== head) throw new Error(`The tag ${tag} doesn't point at the commit that was checked out.`);
  } else if (env.GITHUB_EVENT_NAME !== "workflow_dispatch") throw new Error(`The event ${env.GITHUB_EVENT_NAME || "(none)"} never publishes.`);
  try { git("merge-base", "--is-ancestor", head, "refs/remotes/origin/main"); }
  catch { throw new Error(`The commit ${head.slice(0, 12)} is not on main.`); }
  if (env.GITHUB_EVENT_NAME !== "release") return version;
  const response = await get(`${REGISTRY}/loxomi/${version}`, { signal: AbortSignal.timeout(30_000) });
  if (response.status === 200) throw new Error(`npm already has loxomi ${version}. A version can never be published twice.`);
  if (response.status !== 404) throw new Error(`Couldn't ask npm about loxomi ${version}: it answered ${response.status}.`);
  return version;
}

if (import.meta.main ?? process.argv[1]?.endsWith("release-check.mjs")) {
  try {
    const version = await check();
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `version=${version}\n`);
    console.log(`loxomi ${version} can be ${process.env.GITHUB_EVENT_NAME === "release" ? "published" : "built. This run doesn't publish"}.`);
  } catch (e) {
    console.error(`::error::${e.message}`);
    process.exit(1);
  }
}

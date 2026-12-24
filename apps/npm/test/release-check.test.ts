import { afterAll, beforeAll, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// @ts-expect-error A plain script, so that the workflow runs it with Node alone.
import { check } from "../release-check.mjs";

let root = "", asked: string[] = [];
const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", ...args], { cwd: root, encoding: "utf8" }).trim();
const npm = (status: number) => async (url: string) => { asked.push(url); return { status }; };
const release = { GITHUB_REPOSITORY: "Second-Axis/loxomi", GITHUB_EVENT_NAME: "release", RELEASE_TAG: "v1.2.3" };
const run = (env: Record<string, string> = {}, status = 404) => { asked = []; return check({ env: { ...release, ...env }, cwd: root, get: npm(status) }); };

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "lm-release-"));
  git("init", "-q", "-b", "main");
  mkdirSync(join(root, "apps/desktop"), { recursive: true });
  writeFileSync(join(root, "apps/desktop/package.json"), JSON.stringify({ version: "1.2.3" }));
  git("add", "."); git("commit", "-qm", "release");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("tag", "v1.2.3");
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

test("a release of this version from main passes, and npm is asked about exactly that version", async () => {
  expect(await run()).toBe("1.2.3");
  expect(asked).toEqual(["https://registry.npmjs.org/loxomi/1.2.3"]);
});
test("a run by hand, which never publishes, passes without a tag and for a version that npm has", async () => {
  expect(await run({ GITHUB_EVENT_NAME: "workflow_dispatch", RELEASE_TAG: "" }, 200)).toBe("1.2.3");
});
test("a tag that isn't v<version> is refused", async () => {
  for (const tag of ["v1.2.4", "1.2.3", "v1.2.3-beta", "", "v1.2.3; true"]) await expect(run({ RELEASE_TAG: tag })).rejects.toThrow("The tag must be v1.2.3.");
  expect(asked).toEqual([]);
});
test("a version that npm has is refused, and so is any unclear answer", async () => {
  await expect(run({}, 200)).rejects.toThrow("npm already has loxomi 1.2.3");
  for (const status of [301, 401, 429, 500, 503]) await expect(run({}, status)).rejects.toThrow(`it answered ${status}`);
});
test("a fork, the private repository and other events are refused", async () => {
  for (const repository of ["someone/loxomi", "Second-Axis/loxomi-private", ""]) await expect(run({ GITHUB_REPOSITORY: repository })).rejects.toThrow("Only Second-Axis/loxomi publishes");
  for (const event of ["pull_request", "pull_request_target", "push", ""]) await expect(run({ GITHUB_EVENT_NAME: event })).rejects.toThrow("never publishes");
  expect(asked).toEqual([]);
});
test("a tagged commit that is not on main is refused, and so is a tag on another commit", async () => {
  git("checkout", "-q", "--detach");
  git("commit", "-q", "--allow-empty", "-m", "beside main");
  await expect(run()).rejects.toThrow("doesn't point at the commit");
  git("tag", "-f", "v1.2.3");
  await expect(run()).rejects.toThrow("is not on main");
  expect(asked).toEqual([]);
  git("checkout", "-q", "main"); git("tag", "-f", "v1.2.3");
});

// The app's own look at the teams this Mac joined (task 993). The files are written by the web server's store, as in the app.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Teams } from "../../src/teams";
import { forget, markReturned, save, setFolder, teamId, type TeamRecord } from "../../../factory-ui/lib/team/store";

const at = realpathSync(mkdtempSync(join(tmpdir(), "lm-teams-"))), dir = join(at, "teams"), before = process.env.LM_TEAMS_DIR;
const page = "https://factory.acme.com", id = teamId(page, "atlas");
const record: TeamRecord = { version: 1, page, relay: page, client: { id: "desktop.apps" }, workspace: "atlas", email: "kabir@acme.com", sub: "1", joinedAt: "2026-12-23T00:00:00Z",
  joined: { project: { id, name: "atlas", remotes: ["github.com/acme/atlas"] }, factory: { id: "atlas", name: "atlas" }, owner: { name: "Sam" }, me: { id: "user:kabir@acme.com", name: "Kabir" } } };
const checkout = (name: string, remote?: string) => {
  const path = join(at, name);
  mkdirSync(join(path, ".git"), { recursive: true });
  writeFileSync(join(path, ".git/config"), remote ? `[remote "origin"]\n\turl = ${remote}\n` : "[core]\n");
  return path;
};
beforeAll(() => { process.env.LM_TEAMS_DIR = dir; });
afterAll(() => { if (before === undefined) delete process.env.LM_TEAMS_DIR; else process.env.LM_TEAMS_DIR = before; rmSync(at, { recursive: true, force: true }); });

test("a Mac without teams has none, and no folder belongs to one", () => {
  const teams = new Teams(dir);
  expect(teams.list()).toEqual([]);
  expect(teams.forFolder(checkout("atlas", "git@github.com:acme/atlas.git"))).toBeUndefined();
});

test("a checkout of the team's project is known by its remote or as the folder the teammate chose; other projects are not", () => {
  save(record);
  const teams = new Teams(dir), view = { id, name: "atlas", owner: "Sam" };
  expect(teams.list()).toEqual([view]);
  expect(teams.forFolder(join(at, "atlas"))).toEqual(view);
  const notes = checkout("notes", "https://github.com/kabir/notes"), plain = checkout("plain");
  expect([teams.forFolder(notes), teams.forFolder(plain)]).toEqual([undefined, undefined]);
  setFolder(id, plain);
  expect(teams.forFolder(plain)).toEqual(view);
  expect(teams.forFolder(plain + "-2")).toBeUndefined();
  save({ ...record, ended: { at: "2026-12-23T01:00:00Z", message: "Sam removed you." } });
  expect(teams.list()).toEqual([{ ...view, ended: "Sam removed you." }]);
  expect(teams.forFolder(join(at, "atlas"))).toBeUndefined();
});

test("the app hears of a joined, ended or left team, and of the way back from Google", async () => {
  const teams = new Teams(dir), heard: string[] = [];
  teams.watch(() => heard.push("changed"), () => heard.push("returned"));
  const next = async (what: string, act: () => void) => {
    heard.length = 0; act();
    for (let i = 0; i < 100 && !heard.includes(what); i++) await new Promise(r => setTimeout(r, 20));
    expect(heard).toContain(what);
  };
  try {
    await new Promise(r => setTimeout(r, 100));
    await next("returned", markReturned);
    await next("changed", () => forget(id));
    expect(heard).not.toContain("returned");
    expect(teams.list()).toEqual([]);
  } finally { teams.stop(); }
});

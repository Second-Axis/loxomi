import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { displayNames, MAX_RECENT, Projects } from "../../src/projects";

const scratch = () => realpathSync(mkdtempSync(join(tmpdir(), "lm-desktop-projects-")));
const id = (p: string) => createHash("sha256").update(p).digest("hex");

describe("Projects", () => {
  test("adds, orders by recency and writes the web app's list as { name: path }, owner-only", () => {
    const d = scratch();
    for (const n of ["a", "b"]) mkdirSync(join(d, n));
    const p = new Projects(join(d, "data", "projects.json"), join(d, "data", "web.json"));
    p.add(join(d, "a"), 1);
    p.add(join(d, "b"), 2);
    expect(p.list().map(x => x.name)).toEqual(["b", "a"]);
    p.add(join(d, "a"), 3);
    expect(p.list().map(x => x.name)).toEqual(["a", "b"]);
    expect(p.list()[0]!.id).toBe(id(join(d, "a")));
    expect(JSON.parse(readFileSync(join(d, "data", "web.json"), "utf8"))).toEqual({ a: join(d, "a"), b: join(d, "b") });
    expect(statSync(join(d, "data", "web.json")).mode & 0o777).toBe(0o600);
    expect(statSync(join(d, "data")).mode & 0o777).toBe(0o700);
    // Reloaded from disk.
    expect(new Projects(join(d, "data", "projects.json"), join(d, "data", "web.json")).list().map(x => x.path)).toEqual([join(d, "a"), join(d, "b")]);
  });

  test("ids use the resolved path, as the host does from its working directory", () => {
    const d = scratch();
    mkdirSync(join(d, "real"));
    symlinkSync(join(d, "real"), join(d, "link"));
    const p = new Projects(join(d, "p.json"), join(d, "w.json"));
    const added = p.add(join(d, "link"));
    expect(added.path).toBe(join(d, "real"));
    expect(added.id).toBe(id(join(d, "real")));
  });

  test("refuses anything but an existing directory", () => {
    const d = scratch();
    writeFileSync(join(d, "file"), "");
    const p = new Projects(join(d, "p.json"), join(d, "w.json"));
    expect(() => p.add(join(d, "missing"))).toThrow("existing folder");
    expect(() => p.add(join(d, "file"))).toThrow("existing folder");
    expect(() => p.add("relative")).toThrow();
  });

  test("first run starts from the list lm web start keeps; later runs don't re-import", () => {
    const d = scratch();
    mkdirSync(join(d, "one"));
    mkdirSync(join(d, "lm", "web"), { recursive: true });
    writeFileSync(join(d, "lm", "web", "projects.json"), JSON.stringify({ one: join(d, "one"), gone: join(d, "gone"), bad: "relative" }));
    const p = new Projects(join(d, "p.json"), join(d, "w.json"), join(d, "lm"));
    expect(p.list().map(x => x.path)).toEqual([join(d, "one")]);
    p.remove(p.list()[0]!.id);
    expect(new Projects(join(d, "p.json"), join(d, "w.json"), join(d, "lm")).list()).toEqual([]);
  });

  test("keeps at most MAX_RECENT", () => {
    const d = scratch();
    const p = new Projects(join(d, "p.json"), join(d, "w.json"));
    for (let i = 0; i < MAX_RECENT + 3; i++) { mkdirSync(join(d, "p" + i)); p.add(join(d, "p" + i), i); }
    expect(p.list().length).toBe(MAX_RECENT);
    expect(p.list()[0]!.name).toBe("p" + (MAX_RECENT + 2));
  });
});

test("display names tell same-named folders apart and stay unique", () => {
  const names = displayNames(["/Users/a/work/app", "/Users/a/side/app", "/Users/a/notes"]);
  expect(names.get("/Users/a/notes")).toBe("notes");
  expect(names.get("/Users/a/work/app")).toBe("app — work");
  expect(names.get("/Users/a/side/app")).toBe("app — side");
  const deep = displayNames(["/x/one/src/app", "/y/one/src/app"]);
  expect(new Set(deep.values()).size).toBe(2);

});

test("open remote projects are listed in the web app's file as { machine, path } and never in projects.json", () => {
  const d = scratch();
  mkdirSync(join(d, "demo"));
  const p = new Projects(join(d, "p.json"), join(d, "w.json"));
  p.add(join(d, "demo"), 1);
  const web = () => JSON.parse(readFileSync(join(d, "w.json"), "utf8"));
  expect(p.setRemote("k1", { project: "demo", machineName: "Lab", entry: { machine: "lab", path: "/home/lm/demo" } })).toBe("demo — Lab");
  // A second open of a same-named project gets a number rather than replacing the first.
  expect(p.setRemote("k2", { project: "demo", machineName: "Lab", entry: { machine: "lab", path: "/home/lm/other/demo" } })).toBe("demo — Lab 2");
  expect(web()).toEqual({ demo: join(d, "demo"), "demo — Lab": { machine: "lab", path: "/home/lm/demo" }, "demo — Lab 2": { machine: "lab", path: "/home/lm/other/demo" } });
  expect(JSON.parse(readFileSync(join(d, "p.json"), "utf8")).projects.map((x: { path: string }) => x.path)).toEqual([join(d, "demo")]);
  // Local changes keep the remote entries; dropping one removes only it.
  p.add(join(d, "demo"), 2);
  expect(Object.keys(web())).toHaveLength(3);
  p.setRemote("k1");
  expect(web()).toEqual({ demo: join(d, "demo"), "demo — Lab 2": { machine: "lab", path: "/home/lm/other/demo" } });
  // A restart starts with no remote entries: nothing stale survives a crash.
  new Projects(join(d, "p.json"), join(d, "w.json"));
  expect(web()).toEqual({ demo: join(d, "demo") });
});

import { expect, test } from "bun:test";
import { addressProject, externalLink, projectUrl, sameOrigin, windowTitle } from "../../src/windows";
import { menuTemplate, type MenuActions } from "../../src/menu";
import { serverEnv, choosePort } from "../../src/webServer";
import { Settings } from "../../src/settings";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("navigation stays on the window's own origin; outside links go to the browser", () => {
  expect(sameOrigin("http://127.0.0.1:3430/x?y", "http://127.0.0.1:3430/")).toBe(true);
  expect(sameOrigin("http://127.0.0.1:3410/", "http://127.0.0.1:3430/")).toBe(false);
  expect(sameOrigin("http://localhost:3430/", "http://127.0.0.1:3430/")).toBe(false);
  expect(sameOrigin("not a url", "http://127.0.0.1:3430/")).toBe(false);
  expect(externalLink("https://github.com/x")).toBe("https://github.com/x");
  expect(externalLink("file:///etc/passwd")).toBeUndefined();
  expect(externalLink("javascript:alert(1)")).toBeUndefined();
});

test("project addresses and titles", () => {
  expect(projectUrl("http://127.0.0.1:3430", "abc")).toBe("http://127.0.0.1:3430/?project=abc");
  expect(projectUrl("http://127.0.0.1:3430/?project=old&x=1", "new")).toBe("http://127.0.0.1:3430/?project=new");
  expect(addressProject("http://127.0.0.1:3430/?project=abc")).toBe("abc");
  expect(addressProject("http://127.0.0.1:3430/")).toBeUndefined();
  expect(windowTitle("app")).toBe("app");
  expect(windowTitle("app", "devbox")).toBe("app — devbox");
});

test("menu bar: standard macOS menus, shortcuts and Open Recent", () => {
  const calls: string[] = [];
  const a = new Proxy({}, { get: (_t, k) => (...args: unknown[]) => calls.push(String(k) + (args.length ? ":" + args.join(",") : "")) }) as MenuActions;
  const menu = menuTemplate("LM", [{ id: "p1", name: "demo", path: "/x/demo" }], a);
  expect(menu.map(m => m.label ?? m.role)).toEqual(["LM", "File", "editMenu", "View", "Go", "windowMenu", "help"]);
  const file = menu[1]!.submenu as { label?: string; accelerator?: string; submenu?: { label?: string; click?: () => void }[]; click?: () => void }[];
  expect(file.find(i => i.label === "Open Project…")!.accelerator).toBe("CmdOrCtrl+O");
  expect(file.find(i => i.label === "New Window")!.accelerator).toBe("CmdOrCtrl+N");
  const recent = file.find(i => i.label === "Open Recent")!.submenu!;
  expect(recent[0]!.label).toBe("demo");
  recent[0]!.click!();
  const app = menu[0]!.submenu as { label?: string; role?: string; click?: () => void }[];
  app.find(i => i.label === "Settings…")!.click!();
  expect(calls).toEqual(["openRecent:p1", "showHome:settings"]);
  expect(app.some(i => i.role === "quit")).toBe(true);
  const empty = menuTemplate("LM", [], a)[1]!.submenu as { label?: string; submenu?: { label?: string; enabled?: boolean }[] }[];
  expect(empty.find(i => i.label === "Open Recent")!.submenu![0]).toEqual({ label: "No Recent Projects", enabled: false });
});

test("the web server gets only what it needs, on its own port", async () => {
  const env = serverEnv(3430, { home: "/h", path: "/bin", projectsFile: "/h/web.json" });
  expect(env).toEqual({ ELECTRON_RUN_AS_NODE: "1", NODE_ENV: "production", NEXT_TELEMETRY_DISABLED: "1", HOSTNAME: "127.0.0.1",
    PORT: "3430", FACTORY_PORT: "3430", LM_PROJECTS_FILE: "/h/web.json", HOME: "/h", PATH: "/bin" });
  expect(await choosePort(3430, async p => p === 3432)).toBe(3432);
  await expect(choosePort(3430, async () => false)).rejects.toThrow("No free local port");
});

test("settings: environment, then the owner's choice, then the build's checkout; never port 3410", () => {
  const d = mkdtempSync(join(tmpdir(), "lm-desktop-settings-"));
  const build = { lmRoot: "/built", commit: "c", builtAt: "", version: "0.1.0" };
  const s = new Settings(join(d, "s.json"), build, {});
  expect([s.lmRoot, s.lmRootSource, s.port]).toEqual(["/built", "build", 3430]);
  s.setLmRoot("/mine");
  expect(JSON.parse(readFileSync(join(d, "s.json"), "utf8"))).toEqual({ lmRoot: "/mine" });
  expect(new Settings(join(d, "s.json"), build, {}).lmRoot).toBe("/mine");
  expect(new Settings(join(d, "s.json"), build, { LM_DESKTOP_LM_ROOT: "/env", LM_DESKTOP_PORT: "3491" })).toMatchObject({ lmRoot: "/env", lmRootSource: "environment", port: 3491 });
  expect(new Settings(join(d, "s.json"), build, { LM_DESKTOP_PORT: "3410" }).port).toBe(3430);
  s.setLmRoot(undefined);
  expect(new Settings(join(d, "s.json"), build, {}).lmRootSource).toBe("build");
});

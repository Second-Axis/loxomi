import { expect, test } from "bun:test";
import { addressProject, externalLink, isJoin, joinUrl, projectUrl, sameOrigin, teamUrl, windowTitle } from "../../src/windows";
import { menuTemplate, type MenuActions } from "../../src/menu";
import { serverEnv, choosePort } from "../../src/webServer";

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
  expect(joinUrl("http://127.0.0.1:3430")).toBe("http://127.0.0.1:3430/join");
  expect([isJoin("http://127.0.0.1:3430/join"), isJoin("http://127.0.0.1:3430/?project=join")]).toEqual([true, false]);
  expect(teamUrl("http://127.0.0.1:3430", "t1")).toBe("http://127.0.0.1:3430/?project=t1");
  expect(teamUrl("http://127.0.0.1:3430", "t1", true)).toBe("http://127.0.0.1:3430/?project=t1&leave=1");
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
  file.find(i => i.label === "Join a Team…")!.click!();
  const app = menu[0]!.submenu as { label?: string; role?: string; accelerator?: string; click?: () => void }[];
  app.find(i => i.label === "Settings…")!.click!();
  // Quit is LM's own entry, not macOS's, so that LM can say that its agents go on (quit.ts).
  expect(app.at(-1)).toMatchObject({ label: "Quit LM", accelerator: "CmdOrCtrl+Q" });
  expect(app.some(i => i.role === "quit")).toBe(false);
  app.at(-1)!.click!();
  expect(calls).toEqual(["openRecent:p1", "joinTeam", "showHome:settings", "quit"]);
  const empty = menuTemplate("LM", [], a)[1]!.submenu as { label?: string; submenu?: { label?: string; enabled?: boolean }[] }[];
  expect(empty.find(i => i.label === "Open Recent")!.submenu![0]).toEqual({ label: "No Recent Projects", enabled: false });
});

test("the web server gets only what it needs, on its own port", async () => {
  const env = serverEnv(3430, { home: "/h", path: "/bin", projectsFile: "/h/web.json", commandFile: "/h/lm.json", teamsDir: "/h/teams" });
  expect(env).toEqual({ ELECTRON_RUN_AS_NODE: "1", NODE_ENV: "production", NEXT_TELEMETRY_DISABLED: "1", HOSTNAME: "127.0.0.1",
    PORT: "3430", FACTORY_PORT: "3430", LM_PROJECTS_FILE: "/h/web.json", LM_COMMAND_FILE: "/h/lm.json", LM_TEAMS_DIR: "/h/teams", HOME: "/h", PATH: "/bin" });
  expect(await choosePort(3430, async p => p === 3432)).toBe(3432);
  await expect(choosePort(3430, async () => false)).rejects.toThrow("No free local port");
});

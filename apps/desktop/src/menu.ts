// The macOS menu bar. Plain data so the shape can be tested without Electron; main.ts attaches the
// actions. Standard roles keep copy, paste, undo, full screen and window cycling native.
import type { MenuItemConstructorOptions } from "electron";

export type MenuActions = {
  openFolder(): void;
  joinTeam(): void;
  openRecent(id: string): void;
  clearRecent(): void;
  newWindow(): void;
  showHome(view?: "projects" | "machines" | "settings"): void;
  addMachine(): void;
  reloadProject(): void;
  showDataFolder(): void;
  showLogs(): void;
  quit(): void;
};

export function menuTemplate(name: string, recent: { id: string; name: string; path: string }[], a: MenuActions,
  dev = false): MenuItemConstructorOptions[] {
  return [
    { label: name, submenu: [
      { role: "about", label: "About " + name },
      { type: "separator" },
      { label: "Settings…", accelerator: "CmdOrCtrl+,", click: () => a.showHome("settings") },
      { type: "separator" },
      { role: "services" },
      { type: "separator" },
      { role: "hide", label: "Hide " + name },
      { role: "hideOthers" },
      { role: "unhide" },
      { type: "separator" },
      // Not the role: main.ts may have something to say first.
      { label: "Quit " + name, accelerator: "CmdOrCtrl+Q", click: () => a.quit() },
    ] },
    { label: "File", submenu: [
      { label: "New Window", accelerator: "CmdOrCtrl+N", click: () => a.newWindow() },
      { label: "Open Project…", accelerator: "CmdOrCtrl+O", click: () => a.openFolder() },
      { label: "Join a Team…", click: () => a.joinTeam() },
      { label: "Open Recent", submenu: recent.length ? [
        ...recent.slice(0, 10).map((p): MenuItemConstructorOptions => ({ label: p.name, sublabel: p.path, click: () => a.openRecent(p.id) })),
        { type: "separator" },
        { label: "Clear Menu", click: () => a.clearRecent() },
      ] : [{ label: "No Recent Projects", enabled: false }] },
      { type: "separator" },
      { label: "Add Machine…", click: () => a.addMachine() },
      { type: "separator" },
      { role: "close", label: "Close Window" },
    ] },
    { role: "editMenu" },
    { label: "View", submenu: [
      { label: "Reload", accelerator: "CmdOrCtrl+R", click: () => a.reloadProject() },
      { type: "separator" },
      { role: "resetZoom" },
      { role: "zoomIn" },
      { role: "zoomOut" },
      { type: "separator" },
      { role: "togglefullscreen" },
      ...(dev ? [{ type: "separator" } as const, { role: "toggleDevTools" } as const] : []),
    ] },
    { label: "Go", submenu: [
      { label: "Projects", accelerator: "CmdOrCtrl+1", click: () => a.showHome("projects") },
      { label: "Machines", accelerator: "CmdOrCtrl+2", click: () => a.showHome("machines") },
    ] },
    { role: "windowMenu" },
    { role: "help", submenu: [
      { label: "Show App Data Folder", click: () => a.showDataFolder() },
      { label: "Show Web App Log", click: () => a.showLogs() },
    ] },
  ];
}

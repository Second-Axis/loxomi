// Drives the packaged LM.app with Playwright's Electron support, against an isolated HOME, port and
// LM host. Shared by test/e2e.ts (the local check) and test/machines-e2e.ts (the SSH machine check).
import { _electron, type ElectronApplication, type Page } from "playwright-core";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";

// Run from apps/desktop (npm run e2e). Works under Node, which Playwright needs.
export const desktop = resolve(process.env.LM_DESKTOP_DIR ?? process.cwd());
export const repoRoot = resolve(desktop, "../..");
export const appExe = process.env.LM_APP ?? join(desktop, "out", "LM-darwin-arm64", "LM.app", "Contents", "MacOS", "LM");

/** `env` replaces the usual test environment; `exe` runs another copy of the app. */
export type Isolated = { home: string; webPort: number; shots: string; extraEnv?: Record<string, string>; env?: Record<string, string>; exe?: string };

/** The port `lm agents start` gives a project's host (cli agentService.hostArgs): fixed per path. */
export function hostPort(path: string) {
  return 20000 + (parseInt(createHash("sha256").update(path).digest("hex").slice(0, 8), 16) % 25000);
}

export function isolatedEnv(o: Isolated): Record<string, string> {
  return {
    HOME: o.home,
    PATH: [join(process.env.HOME ?? "", ".bun", "bin"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":"),
    TMPDIR: process.env.TMPDIR ?? "/tmp",
    LANG: "en_US.UTF-8",
    // The host code under test is this checkout; the app's own data, web port and host port are private.
    LM_DESKTOP_LM_ROOT: repoRoot,
    LM_DESKTOP_PORT: String(o.webPort),
    // No relay connector for test hosts; each gets its own per-path port (checked free by the test).
    LM_DESKTOP_HOST_ARGS: "--local-only",
    LM_DESKTOP_TEST: "1",
    ...(o.extraEnv ?? {}),
  };
}

export async function launch(o: Isolated): Promise<{ app: ElectronApplication; home: Page }> {
  mkdirSync(o.shots, { recursive: true });
  const app = await _electron.launch({ executablePath: o.exe ?? appExe, args: [], env: o.env ?? isolatedEnv(o), cwd: o.home, timeout: 60_000 });
  const log = join(o.shots, "app.log");
  for (const stream of [app.process().stdout, app.process().stderr]) stream?.on("data", (b: Buffer) => appendFileSync(log, b));
  const home = await app.firstWindow();
  await home.waitForSelector("#main .toolbar h1");
  return { app, home };
}

/** Like macOS's `security` for the three things LM.app asks of it (LM_TEAMS_SECURITY), with one file for each sign-in in
 *  `dir`. A keychain of a test's own would make macOS ask on the screen of whoever sits here. */
export function keychainStandIn(dir: string) {
  const at = join(dir, "keychain"), file = join(dir, "security");
  mkdirSync(at, { recursive: true });
  writeFileSync(file, `#!/bin/bash
at="${at}"
if [ "$1" = -i ]; then read -r line; set -- $(printf %s "$line" | tr -d '"'); fi
what=$1; shift; while [ $# -gt 0 ]; do case "$1" in -a) a=$2; shift;; -s) s=$2; shift;; -w) w=$2;; esac; shift; done
case "$what" in
  add-generic-password) printf %s "$w" > "$at/$s.$a";;
  find-generic-password) [ -f "$at/$s.$a" ] && cat "$at/$s.$a" && echo || exit 44;;
  delete-generic-password) rm "$at/$s.$a" 2>/dev/null || exit 44;;
  *) exit 2;;
esac
`, { mode: 0o700 });
  return file;
}

/** The native folder picker can't be driven, so the test answers it with a chosen path. */
export async function answerFolderPicker(app: ElectronApplication, path: string) {
  await app.evaluate(({ dialog }, p) => {
    dialog.showOpenDialog = (async () => ({ canceled: false, filePaths: [p] })) as typeof dialog.showOpenDialog;
  }, path);
}

export async function windowAt(app: ElectronApplication, match: (url: string) => boolean, timeout = 120_000): Promise<Page> {
  const start = Date.now();
  for (;;) {
    const page = app.windows().find(w => match(w.url()));
    if (page) return page;
    if (Date.now() - start > timeout) throw new Error("No window matching in time. Windows: " + app.windows().map(w => w.url()).join(", "));
    await new Promise(r => setTimeout(r, 250));
  }
}

export async function shot(page: Page, dir: string, name: string) {
  const path = join(dir, name + ".png");
  await page.screenshot({ path });
  console.log("  screenshot " + path);
  return path;
}

export async function snapshot(app: ElectronApplication) {
  return app.evaluate(() => (globalThis as unknown as { __lm: { snapshot(): unknown } }).__lm.snapshot()) as Promise<{
    projects: { id: string; name: string; path: string; host?: { state: string }; open: boolean; error?: string; busy?: unknown; outdated?: boolean }[];
    settings: { checkout?: string; lmSource: string; builtin?: { id: string; commit: string; bun: string } };
    tools: { id: string; state: string; path?: string; detail?: string }[] | null;
    waitingFor?: string;
    machines: { id: string; name: string; kind: string; state: string; projects: unknown[] | null }[] | null;
    machineError: string;
    links: { key: string; machine: string; path: string; state: string; url?: string; open: boolean; error?: string }[];
    server: { state: string; port?: number; detail?: string };
  }>;
}

export async function until<T>(what: string, check: () => Promise<T | undefined | false> | T | undefined | false, timeout = 120_000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const v = await check();
    if (v) return v;
    if (Date.now() - start > timeout) throw new Error("timed out: " + what);
    await new Promise(r => setTimeout(r, 300));
  }
}

/**
 * A project window whose host answers. The sidebar footer no longer says "Local host connected" (task 180): a
 * connected window has the orchestrator's composer and no "Host disconnected" in the footer. With stats, the footer
 * must also show the host's CPU and RAM, which a host with GET /host/stats (this checkout's) reports.
 */
export async function connected(page: Page, o: { timeout?: number; stats?: boolean } = {}) {
  const timeout = o.timeout ?? 90_000;
  await page.getByPlaceholder(/Message [Oo]rchestrator/).waitFor({ timeout });
  const footer = page.locator("footer.hostFooter");
  await footer.waitFor({ timeout });
  if (o.stats) await footer.locator('[role=group][aria-label="Host machine usage"]').waitFor({ timeout });
  const text = (await footer.textContent()) ?? "";
  if (/Host disconnected/.test(text)) throw new Error("the footer says the host is disconnected: " + text.trim());
  return text.replace(/\s+/g, " ").trim();
}

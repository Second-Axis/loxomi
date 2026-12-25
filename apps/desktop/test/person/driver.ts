// The Mac that the person of person.ts sits at: one LM.app without a window on the screen. It takes the commands of the
// person's `mac` and answers with a picture and with what the Mac itself would show. Runs in Node, which Playwright needs.
//
// Nothing of it may appear on the screen of whoever really sits at this Mac, or reach their clipboard. So Mac dialogs, the
// browser, Finder, the clipboard and the menus that only concern a window on the screen are answered here.
// It listens on 127.0.0.1 and answers only with the key of this start, which is in a file that only this user can read.
import type { ElectronApplication, Locator, Page } from "playwright-core";
import { appendFileSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { userInfo } from "node:os";
import { join } from "node:path";
import { keychainStandIn, launch } from "../harness";
import type { Mac } from "./person";

const folder = process.argv[2]!, owner = userInfo().homedir;
const note = (pid: number) => appendFileSync(join(folder, "pids.log"), pid + " " + Date.now() + "\n");
note(process.pid);
const mac = JSON.parse(readFileSync(join(folder, "mac.json"), "utf8")) as Mac;
mac.env.LM_TEAMS_SECURITY = keychainStandIn(folder);
const log = (text: string) => appendFileSync(join(folder, "logs", "driver.log"), new Date().toISOString() + " " + text + "\n");
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/** What waits or happened in LM.app's main process, in place of the Mac's own windows. */
type Held = { dialogs: { kind: "folder" | "save" | "message"; opts: { title?: string; message?: string; detail?: string; buttons?: string[] }; done(v: unknown): void }[]; links: string[]; shown: string[]; clip: string; front: number };
type Main = { __person: Held; __lm?: { links?(): string[]; fronts?(): number[] } };
type At = { x: number; y: number };

let app: ElectronApplication | undefined, current: Page, pictures = 0, linksSeen = 0, shownSeen = 0, frontsSeen = 0;
const known = new WeakSet<Page>();
/** In the page: LM's Copy buttons write here instead of the owner's clipboard. */
const ownClipboard = () => {
  const copied = (window as unknown as { lmCopied(text: string): Promise<void> }).lmCopied;
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: (text: string) => copied(String(text)) } });
};
async function open() {
  linksSeen = shownSeen = frontsSeen = 0;
  const started = await launch({ home: mac.env.HOME!, webPort: 0, shots: join(folder, "logs"), env: mac.env, exe: mac.exe });
  app = started.app;
  note(app.process().pid!);
  app.process().on("exit", code => { log("LM ended " + code); app = undefined; });
  await app.evaluate(({ dialog, shell, app, clipboard, BrowserWindow }) => {
    const g: Held = (globalThis as unknown as Main).__person = { dialogs: [], links: [], shown: [], clip: "", front: 0 };
    const ask = (kind: "folder" | "save" | "message") => ((...a: unknown[]) => new Promise(done =>
      g.dialogs.push({ kind, opts: JSON.parse(JSON.stringify((a.length > 1 ? a[1] : a[0]) ?? {})), done }))) as never;
    dialog.showOpenDialog = ask("folder"); dialog.showSaveDialog = ask("save"); dialog.showMessageBox = ask("message");
    dialog.showErrorBox = (title, content) => { g.shown.push("A Mac alert appeared: " + title + " " + content); };
    shell.openExternal = async url => { g.links.push(url); };
    shell.openPath = async path => { g.shown.push("The Mac opened: " + path); return ""; };
    shell.showItemInFolder = path => { g.shown.push("Finder showed: " + path); };
    app.addRecentDocument = () => {};
    clipboard.writeText = (text => { g.clip = text; }) as typeof clipboard.writeText;
    clipboard.readText = (() => g.clip) as unknown as typeof clipboard.readText;
    BrowserWindow.getFocusedWindow = () => BrowserWindow.fromId(g.front);
  });
  await app.context().exposeBinding("lmCopied", (_from, text: string) => copy(text));
  await app.context().addInitScript(ownClipboard);
  current = started.home;
  await current.evaluate(ownClipboard);
}
const main = <T, A>(does: (g: Main, a: A) => T, a: A) => app!.evaluate((_, [code, a]) => (0, eval)("(" + code + ")")(globalThis, a), [String(does), a] as const) as Promise<T>;
const copy = (text: string) => main((g, t) => { g.__person.clip = t; }, text);
const windows = () => app!.windows().filter(w => !w.isClosed());
const titleOf = (w: Page) => app!.browserWindow(w).then(b => b.evaluate(x => x.getTitle())).catch(() => "?");
const idOf = (w: Page) => app!.browserWindow(w).then(b => b.evaluate(x => x.id)).catch(() => 0);
const links = () => main(g => [...g.__lm?.links?.() ?? [], ...g.__person.links], 0);

/** What a person sees after an action. */
async function look(first = ""): Promise<string> {
  if (!app) return "LM isn't running. `mac start` opens it.";
  const list = windows();
  if (!list.length) return [first, "LM has no window open. `mac menu` shows its menu bar, and `mac start` opens its first window again."].filter(Boolean).join("\n");
  // A new window is in front, and so is one that LM brought forward.
  const fronts = await main(g => g.__lm?.fronts?.() ?? [], 0), ids = await Promise.all(list.map(idOf));
  const fresh = list.findLast(w => !known.has(w)) ?? (fronts.length > frontsSeen ? list[ids.indexOf(fronts.at(-1)!)] : undefined);
  frontsSeen = fronts.length;
  if (fresh || !list.includes(current)) current = fresh ?? list.at(-1)!;
  for (const w of list) known.add(w);
  const out = first ? [first] : [], path = join(folder, "pictures", String(++pictures).padStart(3, "0") + ".png");
  await current.screenshot({ path, scale: "css", timeout: 20_000 });
  const names = await Promise.all(list.map(titleOf));
  out.push(`PICTURE ${path}  window “${names[list.indexOf(current)]}”` + (list.length > 1 ? `  (open windows: ${names.map((n, i) => i + 1 + " “" + n + "”").join(", ")})` : ""));
  for (const { kind, opts } of await main(g => g.__person.dialogs.map(d => ({ kind: d.kind, opts: d.opts })), 0))
    out.push(kind === "message" ? `A MAC DIALOG IS OPEN: “${opts.message ?? ""}” ${opts.detail ?? ""} Buttons: ${(opts.buttons ?? ["OK"]).map(b => "[" + b + "]").join(" ")}. Answer with \`mac dialog "<button>"\`.`
      : `A MAC FOLDER PICKER IS OPEN: “${opts.title ?? "Open"}”. Choose with \`mac folder <path>\` or \`mac folder cancel\`.`);
  const opened = await links();
  if (opened.length > linksSeen) out.push(`THE BROWSER OPENED A PAGE: ${opened.at(-1)!.slice(0, 160)}  (\`mac browser\` shows it)`);
  linksSeen = opened.length;
  const shown = await main(g => g.__person.shown, 0);
  out.push(...shown.slice(shownSeen));
  shownSeen = shown.length;
  return out.join("\n");
}
const ROLES = ["button", "link", "tab", "menuitem", "menuitemradio", "menuitemcheckbox", "option", "switch", "checkbox", "radio", "combobox", "textbox"] as const;
type Spot = { text: string; at?: At; over?: string };
/** In the page: where a person would click this. That is the place nearest to its middle where they see it, because a menu or
 *  a dialog can lie over the rest. over: what lies over all of it. Neither of the two: it has to be scrolled to first. */
const spot = async (e: Element): Promise<Spot | undefined> => {
  // The words of a link can break over two lines, and the middle of both is empty. Its longest piece is what people hit.
  const boxes = [...e.getClientRects()].filter(r => r.width >= 2 && r.height >= 2).sort((a, b) => b.width - a.width);
  if (!boxes.length) return;
  const words = (x: Element) => (x.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 60), text = words(e);
  // What the window and the lists around it show of it.
  const shown = await new Promise<DOMRectReadOnly>(done => {
    const o = new IntersectionObserver(([i]) => { o.disconnect(); done(i!.intersectionRect); });
    o.observe(e);
    setTimeout(() => done(new DOMRect(0, 0, innerWidth, innerHeight)), 1000); // A page that doesn't draw gives no answer.
  });
  // A clear layer hides nothing: the whole card of a message takes the click for its title.
  const hides = (x: Element) => {
    const s = getComputedStyle(x);
    return s.backgroundImage !== "none" || !/^rgba\(.*, 0\)$|\/ 0\)$/.test(s.backgroundColor) || /^(img|canvas|video)$/i.test(x.tagName);
  };
  let over: string | undefined;
  for (const r of boxes) {
    const left = Math.max(r.left, shown.left), top = Math.max(r.top, shown.top), width = Math.min(r.right, shown.right) - left, height = Math.min(r.bottom, shown.bottom) - top;
    if (width < 2 || height < 2) continue;
    const parts = [0.5, 0.3, 0.7, 0.1, 0.9], far = (n: number) => Math.abs(n - 0.5);
    for (const [px, py] of parts.flatMap(x => parts.map(y => [x, y] as const)).sort((a, b) => far(a[0]) + far(a[1]) - far(b[0]) - far(b[1]))) {
      const x = left + width * px, y = top + height * py, hit = document.elementFromPoint(x, y);
      if (!hit) continue;
      let on: Element | null = hit;
      while (on && !on.contains(e) && !e.contains(on) && !hides(on)) on = on.parentElement;
      if (!on || on.contains(e) || e.contains(on)) return { text, at: { x: Math.round(x), y: Math.round(y) } };
      // Around an open dialog, an empty layer lies over the page.
      const open = "dialog[open], [role=dialog], [role=alertdialog], [role=menu], [role=listbox]";
      over ??= words(hit.closest(open) ?? on) || words(document.querySelector(open) ?? on) || "an empty layer";
    }
  }
  return { text, ...(over ? { over } : {}) };
};
/** Everything that has these words, controls before plain text. */
async function find(words: string) {
  const seen: (Spot & { el: Locator })[] = [];
  const add = async (all: Locator) => {
    for (const el of await all.all()) {
      const s = await el.evaluate(spot).catch(() => undefined);
      if (s && !seen.some(o => o.at && s.at && Math.abs(o.at.x - s.at.x) < 6 && Math.abs(o.at.y - s.at.y) < 6)) seen.push({ ...s, el });
    }
  };
  for (const exact of [true, false]) {
    for (const role of ROLES) await add(current.getByRole(role, { name: words, exact }));
    if (!seen.length) { await add(current.getByText(words, { exact })); await add(current.getByPlaceholder(words, { exact })); }
    if (seen.length) break;
  }
  return seen;
}
/** The one place of these words, or what the person reads instead. */
async function placeOf(words: string): Promise<At | string> {
  const all = await find(words), here = all.filter(p => p.at);
  if (!all.length) return `These words aren't on the screen: “${words}”.`;
  if (here.length > 1) return `“${words}” is there ${here.length} times. Take one by its place:\n` + here.slice(0, 12).map(p => `  ${p.at!.x} ${p.at!.y}  ${p.text}`).join("\n");
  if (here[0]) return here[0].at!;
  const { el } = all.find(p => !p.over) ?? all[0]!;
  await el.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => {});
  const now = await el.evaluate(spot).catch(() => undefined);
  return now?.at ?? (now?.over ? `Something lies over “${words}”: “${now.over}”. A person can't reach it now, so nothing was done.` : `“${words}” can't be seen, so nothing was done.`);
}
const size = () => current.evaluate(() => ({ x: innerWidth, y: innerHeight }));
const place = (a: string[]): At | undefined => /^\d+ \d+$/.test(a.slice(0, 2).join(" ")) ? { x: Number(a[0]), y: Number(a[1]) } : undefined;
async function clickAt({ x, y }: At, double = false) {
  // The Mac shows the entries of such a list in a window of its own.
  const list = await current.evaluate(([x, y]) => {
    const e = document.elementFromPoint(x!, y!)?.closest("select");
    e?.focus();
    return e && [...e.options].map(o => o.label);
  }, [x, y]);
  if (list) return look(`A list opens: ${list.map(l => "[" + l + "]").join(" ")}. Choose with \`mac choose "<entry>"\`.`);
  await current.mouse.click(x, y, double ? { clickCount: 2 } : {});
  await sleep(900);
  return look();
}
const selected = (cut: boolean) => current.evaluate(cut => {
  const e = document.activeElement;
  if (!(e instanceof HTMLTextAreaElement || e instanceof HTMLInputElement)) return String(getSelection());
  const text = e.value.slice(e.selectionStart ?? 0, e.selectionEnd ?? 0);
  if (cut && text) document.execCommand("delete");
  return text;
}, cut);
/** What macOS does itself for an entry of the menu bar. Everything else there is LM's own. */
const native: Record<string, () => Promise<unknown>> = {
  // Versions before task 1577 left Quit to macOS.
  quit: async () => { await app?.close().catch(() => {}); app = undefined; }, close: () => does.close!([]),
  copy: async () => copy(await selected(false)), cut: async () => copy(await selected(true)),
  paste: async () => current.keyboard.insertText(await main(g => g.__person.clip, 0)),
  selectall: () => current.keyboard.press("Meta+a"), undo: () => current.keyboard.press("Meta+z"), redo: () => current.keyboard.press("Meta+Shift+z"),
};
native.pasteandmatchstyle = native.paste!;
/** Chooses an entry of the menu bar, by its names or by its keys. Undefined: there is none with these keys. */
async function choose(by: { path: string[] } | { keys: string }): Promise<string | undefined> {
  const front = await idOf(current);
  const got = await app!.evaluate(({ Menu, BrowserWindow }, { by, front }) => {
    (globalThis as unknown as Main).__person.front = front;
    type Item = Electron.MenuItem & { getDefaultRoleAccelerator?(): string | undefined };
    const top = (Menu.getApplicationMenu()?.items ?? []) as Item[], under = (i: Item): Item[] => (i.submenu?.items ?? []) as Item[];
    let item: Item | undefined;
    if ("path" in by) {
      let items = top;
      for (const name of by.path) {
        item = items.find(i => i.visible && i.label.replace(/…$/, "") === name.replace(/…$/, ""));
        if (!item) return { text: `There is no “${name}” there.` };
        items = under(item);
      }
    } else {
      const plain = (keys: string) => keys.toLowerCase().replace(/commandorcontrol|cmdorctrl|command|cmd/, "meta").replace("plus", "=").split("+").sort().join("+");
      const all = (items: Item[]): Item[] => items.flatMap(i => [i, ...all(under(i))]);
      item = all(top).find(i => plain(String(i.accelerator ?? i.getDefaultRoleAccelerator?.() ?? "")) === plain(by.keys));
      if (!item) return {};
    }
    if (!item!.enabled) return { text: `“${item!.label}” is gray.` };
    if (item!.submenu) return { text: item!.label + ": " + under(item!).filter(i => i.visible && i.label).map(i => i.label).join(" | ") };
    const role = String(item!.role ?? "").toLowerCase();
    if (role && !/^(reload|forcereload|resetzoom|zoomin|zoomout)$/.test(role)) return { role, label: item!.label };
    const win = BrowserWindow.fromId(front) ?? undefined;
    item!.click(item!, win, win?.webContents);
    return { text: "", quit: /^Quit /.test(item!.label) };
  }, { by, front });
  if ("quit" in got && got.quit) await ending();
  if (got.text || !("role" in got)) return got.text;
  const act = native[got.role!];
  if (!act) return `“${got.label}” belongs to the Mac, not to LM. The picture wouldn't change.`;
  await act();
  return "";
}
/** Waits while LM quits, until it has ended or asks something. */
async function ending() {
  for (let i = 0; i < 100 && app; i++) {
    if (await main(g => g.__person.dialogs.length, 0).catch(() => 0)) return;
    await sleep(100);
  }
}
const visited = new Map<string, string>();
async function browser(args: string[]) {
  const url = (await links()).at(-1);
  if (!url) return "The browser has no page from LM open.";
  if (url.startsWith("https://auth.openai.com/codex/device")) {
    if (!args.length) return "BROWSER, OpenAI: “Sign in to Codex with ChatGPT. Enter the code that your app shows.”  (`mac browser <code>` enters it)";
    if (args[0] !== mac.code) return "BROWSER, OpenAI: “That code isn't right.”";
    writeFileSync(mac.approve, "");
    return "BROWSER, OpenAI: “You're signed in. You can close this page.”";
  }
  if (mac.signin && /^https:\/\/claude\.(ai|com)\/oauth\/authorize/.test(url)) {
    const back = new URL(new URL(url).searchParams.get("redirect_uri") ?? "https://claude.ai");
    let page = visited.get(url) ?? await (await fetch(mac.signin + "?url=" + encodeURIComponent(url))).text();
    const [, code, state] = />([^<>#\s]+)#([^<>\s]+)</.exec(page) ?? [];
    // Claude's page goes back to LM by itself. It shows a code only for the link that asks for one.
    if (code && back.hostname === "localhost") page = await (await fetch(back.href + "?" + new URLSearchParams({ code, state: state! }))).text();
    visited.set(url, page);
    return "BROWSER, Claude: “" + page.replace(/<(title|style)>.*?<\/\1>/gs, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim() + "”";
  }
  return "BROWSER: " + url + "\nThis page doesn't load: there is no internet.";
}
const does: Record<string, (args: string[]) => Promise<string>> = {
  look: () => look(),
  read: () => current.evaluate(() => {
    const boxes = [...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>("textarea, select, input:not([type=hidden], [type=checkbox], [type=radio], [type=file], [type=button], [type=submit])")]
      .filter(e => e.checkVisibility({ checkVisibilityCSS: true })).map(e => {
        const name = e.ariaLabel || e.labels?.[0]?.innerText || (e instanceof HTMLSelectElement ? "" : e.placeholder) || "a box";
        const value = e instanceof HTMLSelectElement ? e.selectedOptions[0]?.label ?? "" : e.type === "password" ? "•".repeat(e.value.length) : e.value;
        return "  " + name.replace(/\s+/g, " ").trim() + ": " + (value ? "“" + value + "”" : "(empty)");
      });
    return document.body.innerText.slice(0, 14_000) + (boxes.length ? "\n\nIN THE BOXES:\n" + boxes.join("\n") : "");
  }),
  async click(a) {
    const at = place(a);
    if (at) return clickAt(at, a[2] === "double");
    const found = await placeOf(a.join(" "));
    return typeof found === "string" ? look(found) : clickAt(found);
  },
  async choose(a) {
    const ok = await current.evaluate(label => {
      const e = document.activeElement, o = e instanceof HTMLSelectElement && [...e.options].find(o => o.label === label);
      if (!o) return false;
      (e as HTMLSelectElement).value = o.value;
      for (const type of ["input", "change"]) e!.dispatchEvent(new Event(type, { bubbles: true }));
      return true;
    }, a.join(" "));
    return look(ok ? "" : "No open list has that entry.");
  },
  async hover(a) {
    const at = place(a) ?? await placeOf(a.join(" "));
    if (typeof at === "string") return at;
    await current.mouse.move(at.x, at.y);
    await sleep(1100);
    const tip = await current.evaluate(([x, y]) => document.elementFromPoint(x!, y!)?.closest("[title]")?.getAttribute("title"), [at.x, at.y]);
    return look(tip ? `A small label appears at the pointer: “${tip}”` : "");
  },
  async type(a) { await current.keyboard.type(a.join(" "), { delay: 4 }); await sleep(400); return look(); },
  async press(a) {
    const keys = a.join("+").replace(/^(cmd|command)\b/i, "Meta"), chosen = /^Meta\+/.test(keys) ? await choose({ keys }) : undefined;
    if (chosen === undefined) await current.keyboard.press(keys);
    await sleep(900);
    return look(chosen);
  },
  async scroll(a) {
    const v = await size(), at = place(a.slice(1)) ?? { x: v.x / 2, y: v.y / 2 };
    await current.mouse.move(at.x, at.y);
    await current.mouse.wheel(0, a[0] === "up" ? -500 : 500);
    await sleep(500);
    return look();
  },
  async wait(a) { await sleep(Math.min(120, Number(a[0]) || 5) * 1000); return look(); },
  async window(a) { const w = windows()[Number(a[0]) - 1]; if (!w) return `There is no window ${a[0]}.`; current = w; return look(); },
  async close() { await (await app!.browserWindow(current)).evaluate(w => w.close()); await sleep(700); return look("Closed the window."); },
  async folder(a) {
    const path = a.join(" ").replace(/^~/, mac.env.HOME!), before = windows().length;
    const ok = await main((g, path) => {
      const i = g.__person.dialogs.findIndex(d => d.kind !== "message"), [d] = i < 0 ? [] : g.__person.dialogs.splice(i, 1);
      d?.done(path === "cancel" ? { canceled: true, filePaths: [] } : { canceled: false, filePaths: [path], filePath: path });
      return !!d;
    }, path);
    if (!ok) return "No folder picker is open.";
    for (let i = 0; i < 24 && path !== "cancel" && windows().length === before; i++) await sleep(500);
    await sleep(1500);
    return look();
  },
  async dialog(a) {
    const no = await main((g, button) => {
      const i = g.__person.dialogs.findIndex(d => d.kind === "message"), d = g.__person.dialogs[i];
      if (!d) return "No dialog is open.";
      const response = (d.opts.buttons ?? ["OK"]).indexOf(button);
      if (response < 0) return "That dialog has no button “" + button + "”.";
      g.__person.dialogs.splice(i, 1);
      d.done({ response, checkboxChecked: false });
      return "";
    }, a.join(" "));
    if (!no && a.join(" ") === "Quit") await ending();
    await sleep(1000);
    return no || look();
  },
  async menu(a) {
    if (!a.length) return app!.evaluate(({ Menu }) => (Menu.getApplicationMenu()?.items ?? []).map(t => t.label + ": " +
      (t.submenu?.items ?? []).filter(i => i.visible && i.label).map(i => i.label + (i.enabled ? "" : " (gray)")).join(" | ")).join("\n"));
    const said = await choose({ path: a });
    if (said) return said;
    await sleep(1200);
    return look();
  },
  browser,
  async quit() { const said = await choose({ path: ["LM", "Quit LM"] }); return app ? look(said) : "LM is closed."; },
  async start() {
    if (app && windows().length) return look("LM is running already.");
    // What a click on LM in the Dock does.
    if (app) await app.evaluate(({ app }) => { app.emit("activate"); }); else await open();
    await sleep(2000);
    return look();
  },
};
async function answer([command = "", ...rest]: string[]) {
  const act = Object.hasOwn(does, command) ? does[command]! : undefined;
  if (!act) return (command ? `There is no “${command}”. ` : "") + "Commands: " + Object.keys(does).join(", ");
  if (!app && command !== "start") return look();
  // The shell has already turned ~/x into a path of the Mac's own user. The person means their own folder.
  return act(rest.map(a => a === owner || a.startsWith(owner + "/") ? "~" + a.slice(owner.length) : a));
}
let turn: Promise<unknown> = Promise.resolve();
const server = createServer((req, res) => {
  if (req.method !== "POST" || req.headers["x-key"] !== mac.key) { res.writeHead(403).end(); return; }
  const body: Buffer[] = [];
  req.on("data", b => body.push(b)).on("end", () => {
    const args = Buffer.concat(body).toString().split("\0").slice(0, -1);
    turn = turn.then(async () => {
      const said = await answer(args).catch(e => { log("FAILED " + (e as Error).stack); return "That didn't work. `mac look` shows how things stand."; });
      log(JSON.stringify(args).slice(0, 300) + " -> " + said.replace(/\n/g, " / ").slice(0, 300));
      res.end(said + "\n");
    });
  });
});
await open();
server.listen(0, "127.0.0.1", () => {
  const { port } = server.address() as { port: number }, file = join(folder, "mac");
  writeFileSync(join(folder, "key"), "x-key: " + mac.key + "\n", { mode: 0o600 });
  // The key is read from its file, so that it stands in no list of running programs.
  writeFileSync(file + ".new", `#!/bin/sh
# The person's eyes and hands on this Mac. \`mac\` alone lists the commands.
[ $# = 0 ] && set -- ""
printf '%s\\0' "$@" | /usr/bin/curl -q -sS --noproxy '*' --max-time 180 --data-binary @- -H 'content-type: application/octet-stream' -H @'${join(folder, "key")}' http://127.0.0.1:${port}/
`, { mode: 0o700 });
  renameSync(file + ".new", file);
});

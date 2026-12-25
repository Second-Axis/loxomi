// Task 790: one icon per thing, the same on the iPhone, in LM.app and on the web page. components/icons.tsx is the list.
// This compares it with the iPhone app's Swift files and with LM.app's start page, and keeps other files from
// picking an icon of their own.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { Icon, icons, type IconName } from "../components/icons";
import { homeFile, homeSource } from "../scripts/home-icons";
import { stateIcon, statusIcon } from "../app/tasks/detail";

const ui = join(import.meta.dir, "..");
const files = (dir:string, type:RegExp):string[] => readdirSync(dir, { withFileTypes:true }).flatMap(e =>
  e.isDirectory() ? files(join(dir, e.name), type) : type.test(e.name) ? [join(dir, e.name)] : []);
const names = Object.keys(icons) as IconName[];
const entry = (n:IconName) => icons[n] as { ios:string; icon:unknown; tone?:string; desktopOnly?:true };

// ---- the iPhone
// Symbols that aren't an icon for a thing: Markdown's checkboxes (the page has real ones), the dot of an activity without
// a kind of its own, and the iPad's empty column. The page has no share sheet, and no page of its own for one teammate, which
// says so once they are gone.
const phoneOnly = new Set(["checkmark.square.fill", "square", "circle.fill", "rectangle.on.rectangle", "square.and.arrow.up", "person.crop.circle.badge.xmark"]);
export function symbols(swift:string) {
  const found = new Set([...swift.matchAll(/system(?:Image|Name): "([a-z0-9.]+)"/g)].map(m => m[1]!));
  // A choice in place, systemName: ok ? "a" : "b", and every value a `symbol` property or function can have.
  const choices = [...swift.matchAll(/system(?:Image|Name): (?!")([^\n]*)/g), ...swift.matchAll(/\bsymbol\b[^{\n]*String \{([^\n]*)\}\n/g),
    ...swift.matchAll(/\bsymbol\b[^{\n]*String \{\n([\s\S]*?)\n {4}\}/g)];
  for (const [, body] of choices) for (const [, name] of body!.matchAll(/[?:] "([a-z0-9]+(?:\.[a-z0-9]+)*)"/g)) found.add(name!);
  return found;
}
const phone = join(ui, "../ios/LM");
if (existsSync(phone)) {
  const swift = files(phone, /\.swift$/).map(f => readFileSync(f, "utf8"));
  const used = new Set(swift.flatMap(s => [...symbols(s)]));
  assert.ok(used.has("rectangle.split.3x1") && used.has("tray") && used.has("exclamationmark.octagon") && used.has("xmark.shield.fill")
    && used.has("laptopcomputer") && used.has("arrow.up.circle.fill"), "reads symbols from labels, choices and switches: " + [...used].join(" "));
  const known = new Set(names.map(n => entry(n).ios));
  assert.deepEqual([...used].filter(s => !known.has(s) && !phoneOnly.has(s)).sort(), [],
    "the iPhone shows a symbol that components/icons.tsx doesn't have: add a line for what it stands for");
  const all = swift.join("\n");
  assert.deepEqual(names.filter(n => !entry(n).desktopOnly && !all.includes('"' + entry(n).ios + '"')), [],
    "the iPhone no longer shows these symbols: change the line in components/icons.tsx to its new one");
  console.log("PASS every symbol on the iPhone has its icon here, and the other way round");
}

// ---- the table
const drawn = (n:IconName) => renderToStaticMarkup(<Icon name={n} plain/>).replace(/_R_\w*?_/g, "id");
const bySymbol = new Map<string, string>();
for (const n of names) {
  const seen = bySymbol.get(entry(n).ios);
  assert.ok(seen === undefined || seen === drawn(n), n + ": one iPhone symbol, two icons (" + entry(n).ios + ")");
  bySymbol.set(entry(n).ios, drawn(n));
  assert.match(drawn(n), /^<svg [^>]*viewBox="0 0 24 24"[^>]*class="lucide [^>]*aria-hidden="true"/, n);
  assert.equal(entry(n).ios.endsWith(".fill") || entry(n).ios.endsWith(".filled"),
    /<path [^>]*fill="currentColor"/.test(drawn(n)) || ["send", "stop", "attach"].includes(n), n + ": filled on one side, outlined on the other");
}
assert.match(renderToStaticMarkup(<Icon name="needsYou"/>), /class="[^"]*icon-attention/);
assert.doesNotMatch(renderToStaticMarkup(<Icon name="needsYou" plain/>), /icon-attention/);
assert.doesNotMatch(renderToStaticMarkup(<Icon name="queue" aria-label="Queue"/>), /aria-hidden/);
const css = readFileSync(join(ui, "app/globals.css"), "utf8");
for (const tone of new Set(names.flatMap(n => entry(n).tone ?? []))) assert.ok(css.includes(".icon-" + tone + " "), "no color for " + tone);
console.log("PASS one symbol has one icon, filled where the iPhone's is filled, with its color");

// ---- LM.app's start page
if (existsSync(homeFile)) {
  assert.equal(readFileSync(homeFile, "utf8"), homeSource(), "apps/desktop/src/home/icons.ts is out of date: run bun scripts/home-icons.tsx");
  const home = join(homeFile, "..");
  for (const f of files(home, /\.(ts|html)$/)) if (f !== homeFile) assert.doesNotMatch(readFileSync(f, "utf8"), /<(svg|path)\b/, relative(home, f) + " draws its own icon");
  console.log("PASS LM.app's start page has the same icons");
}

// ---- the page
// Only components/icons.tsx takes icons from Lucide; components/ui is shadcn's own code.
const own = [...files(join(ui, "app"), /\.tsx?$/), ...files(join(ui, "lib"), /\.tsx?$/), ...files(join(ui, "components"), /\.tsx?$/)]
  .map(f => relative(ui, f)).filter(f => !f.startsWith("components/ui/") && f !== "components/icons.tsx");
const source = (f:string) => readFileSync(join(ui, f), "utf8");
assert.deepEqual(own.filter(f => /from "lucide-react"|<svg\b/.test(source(f))), [],
  "these files pick an icon of their own: use <Icon name=…/> from components/icons.tsx");
console.log("PASS no other file picks its own icon");

// Each place and the icon it shows, as it stands in the file. Another icon there fails here.
const places:[place:string, file:string, shows:RegExp][] = [
  ["Queue, sidebar", "app/sidebar-queue.tsx", /<Icon name="queue"\/>} label="Queue"/],
  ["Queue, page header", "app/page.tsx", /<Icon name="queue"\/>Queue<\/h1>/],
  ["Message board, sidebar", "app/sidebar-queue.tsx", /<Icon name="messageBoard"\/>} label="Message board"/],
  ["Message board, page header", "app/page.tsx", /<Icon name="messageBoard"\/>Message board<\/h1>/],
  ["Settings, sidebar", "app/page.tsx", /<Icon name="settings"\/> Settings/],
  ["Settings, page header", "app/page.tsx", /<Icon name="settings"\/>Settings<\/h1>/],
  ["Accounts", "app/settings.tsx", /<Icon name="accounts"\/>}>Accounts/],
  ["Monitors", "app/settings.tsx", /<Icon name="monitors"\/>}>Monitors/],
  ["a session", "app/navigation.tsx", /leftSection={<Icon name="session"\/>}/],
  ["a chat that a link opens", "app/chat-links.tsx", /<Icon name="openChat"\/> <span/],
  ["Open chat on a card", "app/tasks/board.tsx", /<Icon name="openChat"\/> Open chat/],
  ["workspace", "app/page.tsx", /label="Workspace"[^>]*icon={<Icon name="folder"\/>}/],
  ["New session", "app/page.tsx", /<Icon name="newSession"\/> New session/],
  ["New task", "app/tasks/board.tsx", /<Icon name="add"\/> New task/],
  ["Needs you, Queue", "app/tasks/board.tsx", /<Icon name="needsYou" className="size-4"\/> Needs you/],
  ["the Queue's states", "app/tasks/detail.tsx", /stateIcon:Record<State, IconName> = { working:"inProgress", waiting:"waiting", you:"needsYou", done:"statusDone", cancelled:"statusCancelled" }/],
  ["Queue columns", "app/tasks/board.tsx", /<Icon name={stateIcon\[c\.id\]} className="size-4"\/> {c\.label}/],
  ["an agent at work on a card", "app/tasks/board.tsx", /t\.active && assignee && <Icon name="working"/],
  ["steps that don't move", "app/tasks/board.tsx", /<Icon name="stalled"\/>{trouble}/],
  ["a status change", "app/tasks/detail.tsx", /entryIcon:[^=]*= { status:"status", message:"message", note:"note", result:"result", created:"created" }/],
  ["Needs your answer, chat", "app/owner-asks.tsx", /<Icon name="needsYou"[^>]*\/>\s*<h2 id="owner-asks-heading"/],
  ["an agent asks you, chat", "app/conversation.tsx", /<Icon name="asksYou"\/> {q\.of/],
  ["an approval, chat", "app/conversation.tsx", /<Icon name="approval"\/> {a\.tool}/],
  ["approvals waiting", "app/approvals.tsx", /<Icon name="approvalsWaiting"[^>]*\/>\s*<h2 id="approvals-heading"/],
  ["one approval", "app/approvals.tsx", /<Icon name="approval" plain[^>]*\/>{worker}/],
  ["a decided approval", "app/approvals.tsx", /state\.resolution === "approved" \? "succeeded" : "refused"/],
  ["a failed turn", "app/timeline.tsx", /<Icon name="warning"\/>\s*<AlertTitle>Turn failed/],
  ["copy a message", "app/timeline.tsx", /state === "Copied" \? "confirm" : "copy"/],
  ["offline, chat", "app/conversation.tsx", /state === "Offline" \? <Icon name="offline"/],
  ["host offline, sidebar", "app/navigation.tsx", /<Icon name="connectionProblem"[^>]*\/>Host offline/],
  ["host offline, page", "app/page.tsx", /<Icon name="connectionProblem"[^>]*\/>}{error \? "Host offline"/],
  ["the Queue can't load", "app/tasks/tasks.tsx", /icon = alert \? "connectionProblem" : "queue"/],
  ["approvals can't load", "app/approvals.tsx", /<Icon name="connectionProblem"\/><AlertDescription>{list \?/],
  ["Sign in with Claude", "app/accounts.tsx", /<Icon name="claudeSignIn"\/> Sign in with Claude/],
  ["an image that isn't there", "app/message-images.tsx", /<Icon name="imageMissing"/],
  ["load an image", "app/message-images.tsx", /<Icon name="retry"\/> Load image/],
];
for (const [place, file, shows] of places) assert.ok(shows.test(source(file)), place + ": another icon, or none, in " + file);
// The iPhone's name for each state and each status, and the page's, side by side.
const ticket = join(phone, "Core/TaskMessage.swift");
if (existsSync(ticket)) {
  const line = readFileSync(ticket, "utf8").match(/var symbol: String \{ switch self \{(.*)/)![1]!;
  const states = [...line.matchAll(/case \.(\w+): "([a-z.]+)"/g)].map(m => [m[1]!, m[2]!]);
  assert.deepEqual(Object.fromEntries(states), Object.fromEntries(Object.entries(stateIcon).map(([state, name]) => [state, entry(name).ios])));
}
const model = join(phone, "Core/Models.swift");
if (existsSync(model)) {
  const body = readFileSync(model, "utf8").match(/static func symbol\(_ s: String\) -> String \{([\s\S]*?)\n {4}\}/)![1]!;
  const statuses = [...body.matchAll(/case "(\w+)": "([a-z.]+)"/g)];
  assert.equal(statuses.length, 7);
  for (const [, status, symbol] of statuses) assert.equal(entry(statusIcon(status!)).ios, symbol, status);
  assert.equal(entry(statusIcon("later")).ios, body.match(/default: "([a-z.]+)"/)![1]);
}
assert.deepEqual(own.filter(f => /(?<!<Icon name="retry"\/>\s*)Retry( task)?<\/Button>/.test(source(f))), [], "Retry without its icon");
console.log("PASS " + places.length + " places show the icon that the list gives them");

// An icon alone needs a name for screen readers and a tooltip.
let alone = 0;
for (const f of own) for (const [tag] of source(f).matchAll(/<(?:UI)?Button\b(?:(?!<Icon|<\/?(?:UI)?Button)[^])*(?=<Icon)/g)) {
  if (!/kind="icon"|size="icon/.test(tag)) continue;
  alone++;
  assert.match(tag, /aria-label=/, f + ": no name on " + tag);
  assert.match(tag, /title=/, f + ": no tooltip on " + tag);
}
assert.ok(alone >= 20, "finds the icon-only buttons: " + alone);
console.log("PASS " + alone + " icon-only buttons have a name and a tooltip");

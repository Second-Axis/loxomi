import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import Navigation from "../app/navigation";
import { SidebarDirectory, QueueTab, viewAfter, type View } from "../app/sidebar-queue";
import { UIProvider } from "../app/ui";

const render = (children:React.ReactNode) => renderToStaticMarkup(<UIProvider>{children}</UIProvider>);
const directory = { workers:[{ agentId:"a1", name:"orchestrator", description:"", status:"idle", queued:0, interrupted:0 }],
  sessions:[{ sessionId:"s-12345678", role:"owner", events:1, running:false, streams:1, members:1 }] } as never;
// Navigation's props differ between committed and locally edited checkouts; pass both shapes.
const nav = { data:directory, disabled:false, offline:false, open:() => {}, createAgent:() => {}, createSession:() => {} } as never;

// Placement: one Queue entry, before the directory search and the Agents section.
const sidebar = render(<SidebarDirectory view="chat" openTasks={() => {}}><Navigation {...(nav as object)}/></SidebarDirectory>);
const tasksAt = sidebar.indexOf(">Queue<"), searchAt = sidebar.indexOf("Filter agents and sessions"), agentsAt = sidebar.indexOf(">Agents");
assert.ok(tasksAt >= 0 && searchAt > tasksAt && agentsAt > searchAt, "Queue must sit directly above the directory and Agents");
assert.equal(sidebar.match(/>Queue</g)?.length, 1);
assert.doesNotMatch(sidebar, />Tasks</);
console.log("PASS Queue is one entry directly above the agent directory");

// Agent rows show just the name: no icon before the label (Aakash #458).
const agents = render(<Navigation {...({ ...(nav as object), data:{ workers:["orchestrator", "ci-agent", "builder"].map((name, i) =>
  ({ agentId:"a" + i, name, description:"", status:"idle", queued:0, interrupted:0 })), sessions:[] } } as never)}/>);
for (const name of ["orchestrator", "ci-agent", "builder"]) {
  const row = agents.match(new RegExp('<button[^>]*class="[^"]*navItem[^"]*"[^>]*>(?:(?!</button>)[\\s\\S])*?>' + name + '<(?:(?!</button>)[\\s\\S])*</button>'))?.[0];
  assert.ok(row, "missing agent row " + name);
  const label = row.match(/class="[^"]*mantine-NavLink-label[^"]*"[^>]*>([^<]*)</)?.[1];
  assert.equal(label, name, "the agent row label is exactly the agent name");
  assert.doesNotMatch(row.slice(0, row.indexOf(">" + name + "<")), /<svg/, "no icon before the agent name");
}
console.log("PASS agent rows show only the agent name, with no icon before it");

// Current-state indication.
const tab = (view:View) => render(<QueueTab view={view} open={() => {}}/>).match(/<button\b[^>]*>/)![0];
assert.match(tab("tasks"), /aria-current="page"/);
for (const v of ["chat", "settings"] as View[]) assert.doesNotMatch(tab(v), /aria-current/);
console.log("PASS the Queue entry marks itself current only while the queue is open");

// Open, close and back behaviour.
assert.equal(viewAfter.open("tasks"), "tasks");
assert.equal(viewAfter.open("settings"), "settings");
assert.equal(viewAfter.close(), "chat");
assert.equal(viewAfter.select(), "chat");
console.log("PASS opening the Queue replaces the view; closing it or selecting a session returns to chat");

// Workspace wiring: the entry follows the workspace controls inside the sidebar (and the mobile drawer),
// there is no other entrance, and the opened view is titled Queue with a close control.
const page = readFileSync(join(import.meta.dir, "../app/page.tsx"), "utf8");
const at = (s:string) => { const i = page.indexOf(s); assert.ok(i >= 0, "page.tsx is missing " + s); return i; };
assert.ok(at('aria-label="Add project"') < at("<SidebarDirectory") && at("<SidebarDirectory") < at("<Navigation "));
assert.ok(at("<SidebarDirectory") < at("onClick={openSettings}"), "Settings stays below the directory");
assert.equal(page.match(/openTasks=\{openTasks\}/g)?.length, 1, "one entry point");
assert.equal(page.match(/viewAfter\.open\("tasks"\)/g)?.length, 1, "one way to open the queue");
assert.doesNotMatch(page, /> ?Queue<\/Button>|queueLink|Tasks<|Close tasks/);
assert.match(page, /<h1>Queue<\/h1>/);
assert.match(page, /aria-label="Close queue"[^>]*onClick=\{\(\) => setView\(viewAfter\.close\(\)\)\}/);
assert.match(page, /const openTasks = \(\) => \{\s*if \(navOpen\) closeDrawer\(\);\s*setDetails\(false\);\s*setView\(viewAfter\.open\("tasks"\)\);/);
assert.match(page, /current=\{view === "chat" \? current\?\.sessionId : undefined\}/);
assert.match(page, /panelOpen = !!\(details && current && view === "chat"\)/);
assert.match(page, /\{mobile \? <Drawer[\s\S]*?\{sidebar\}<\/Drawer> : sidebar\}/);
console.log("PASS the workspace opens the Queue from the sidebar, closes the drawer and details, and closes back to chat");

// #474: the Agents and Sessions headings are a little bolder and stay gray; counts and rows keep their weights.
{
  const css = readFileSync(join(import.meta.dir, "../app/globals.css"), "utf8");
  const rule = (selector:string) => {
    const found = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter(m => m[1].trim() === selector);
    assert.equal(found.length, 1, "one rule for " + selector);
    return Object.fromEntries(found[0][2].split(";").map(d => d.split(":").map(s => s.trim())).filter(d => d[0]));
  };
  const h2 = rule(".sectionHeading h2");
  assert.equal(h2["font-weight"], "600");
  assert.equal(h2.color, "var(--secondary)");
  assert.equal(h2["font-size"], "13px");
  assert.equal(rule(".sectionHeading span")["font-weight"], "400");
  assert.equal(rule(".navItem")["font-weight"], undefined);
  assert.equal(rule(".navItem[data-active]")["font-weight"], "550");
  const appDir = join(import.meta.dir, "../app");
  const users = readdirSync(appDir).filter(f => /\.tsx?$/.test(f) && readFileSync(join(appDir, f), "utf8").includes("sectionHeading"));
  assert.deepEqual(users, ["navigation.tsx"]);
  console.log("PASS section headings are semibold gray; counts and agent rows keep their weights");
}

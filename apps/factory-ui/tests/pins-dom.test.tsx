// Pinned agents and sessions: the sidebar's Pinned section, mounted with React in happy-dom (registered for
// this file only). Checked: the orchestrator starts pinned and can be unpinned, any agent or session can be
// pinned, pins keep their order while the lists below reorder, they survive a reload, search still finds
// them, and a keyboard press keeps focus on the row it moved. Synthetic data only.
import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register({ url:"http://localhost/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { default: assert } = await import("node:assert/strict");
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { UIProvider } = await import("../app/ui");
const { default: Navigation } = await import("../app/navigation");
const { useWorkspaceChoice } = await import("../lib/remember");
type Directory = import("../lib/protocol").Directory;

let failures = 0, passes = 0;
let unmount: (() => Promise<void>) | undefined;
async function test(name: string, check: () => Promise<void>) {
  try { await check(); passes++; console.log("PASS", name); }
  catch (e) { failures++; console.log("FAIL", name, "\n  ", (e as Error).stack?.split("\n").slice(0, 6).join("\n   ")); }
  finally { await unmount?.(); unmount = undefined; localStorage.clear(); }
}

const agent = (name: string, extra: object = {}) => ({ agentId:"id-" + name, name, description:"", status:"idle", queued:0, interrupted:0, ...extra });
const session = (id: string) => ({ sessionId:id, role:"owner", events:1, running:false, streams:1, members:1 });
const team = (names: string[], sessions = ["s-aaaaaaaa", "s-bbbbbbbb"]) =>
  ({ workers:names.map(n => agent(n)), sessions:sessions.map(session) }) as unknown as Directory;

const opened: string[] = [];
// Page verifies the account before the sidebar mounts, so pins have their key.
function Sidebar({ data }: { data: Directory }) {
  useWorkspaceChoice({ mode:"owner" });
  return <UIProvider><Navigation {...({ createSession:() => {} } as object)} data={data} disabled={false} offline={false}
    open={id => opened.push(id)} createAgent={() => {}}/></UIProvider>;
}
async function mount(data: Directory) {
  await unmount?.();
  const box = document.body.appendChild(document.createElement("div"));
  const root = createRoot(box);
  const show = (next: Directory) => act(async () => root.render(<Sidebar data={next}/>));
  await show(data);
  unmount = async () => { await act(async () => root.unmount()); box.remove(); };
  return show;
}
// { Pinned:[…], Agents:[…], Sessions:[…] } as the sidebar shows them.
function lists() {
  const out: Record<string, string[]> = {};
  let at = "";
  for (const el of document.querySelectorAll("nav h2, nav .navItem .mantine-NavLink-label")) {
    if (el.tagName === "H2") out[at = el.firstChild!.textContent!.trim()] = [];
    else out[at]!.push(el.textContent!);
  }
  return out;
}
const button = (label: string) => {
  const found = document.querySelector<HTMLElement>('button[aria-label="' + label + '"]');
  assert.ok(found, "no button " + label);
  return found!;
};
const click = (label: string, detail = 1) => act(async () => {
  button(label).dispatchEvent(new MouseEvent("click", { bubbles:true, detail }));
});

await test("the orchestrator starts pinned, above the agents, and can be unpinned for good", async () => {
  await mount(team(["builder", "orchestrator", "infra"]));
  assert.deepEqual(lists(), { Pinned:["orchestrator"], Agents:["builder", "infra"], Sessions:["Session aaaaaaaa", "Session bbbbbbbb"] });
  await click("Unpin orchestrator");
  assert.deepEqual(lists().Agents, ["builder", "orchestrator", "infra"]);
  assert.equal(lists().Pinned, undefined);
  await mount(team(["builder", "orchestrator", "infra"]));
  assert.equal(lists().Pinned, undefined, "still unpinned after a reload");
});

await test("agents and sessions can be pinned, and pins keep their order while the lists reorder", async () => {
  const show = await mount(team(["orchestrator", "builder", "infra"]));
  await click("Pin Session bbbbbbbb");
  await new Promise(resolve => setTimeout(resolve, 2));
  await click("Pin infra");
  const pinned = ["orchestrator", "Session bbbbbbbb", "infra"];
  assert.deepEqual(lists(), { Pinned:pinned, Agents:["builder"], Sessions:["Session aaaaaaaa"] });
  await show(team(["infra", "worker-1", "builder", "orchestrator"], ["s-bbbbbbbb", "s-aaaaaaaa"]));
  assert.deepEqual(lists(), { Pinned:pinned, Agents:["worker-1", "builder"], Sessions:["Session aaaaaaaa"] });
  await mount(team(["builder", "infra", "orchestrator"]));
  assert.deepEqual(lists().Pinned, pinned, "kept after a reload");
  assert.deepEqual(opened, [], "pinning never opens the chat");
});

await test("a general worker whose job is called orchestrator isn't pinned by itself", async () => {
  await mount({ workers:[agent("worker-1", { general:true, description:"orchestrator" })], sessions:[] } as unknown as Directory);
  assert.deepEqual(lists(), { Agents:["orchestrator"], Sessions:[] });
});

await test("search covers pinned rows, and an agent list emptied by pinning says so", async () => {
  await mount(team(["orchestrator"], []));
  assert.match(document.querySelector("nav")!.textContent!, /No other agents/);
  const box = document.querySelector<HTMLInputElement>('input[aria-label="Filter agents and sessions"]')!;
  const type = (value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(box, value);
    box.dispatchEvent(new Event("input", { bubbles:true }));
  });
  await type("orch");
  assert.deepEqual(lists(), { Pinned:["orchestrator"] });
  assert.doesNotMatch(document.querySelector("nav")!.textContent!, /No matches/);
  await type("zzz");
  assert.match(document.querySelector("nav")!.textContent!, /No matches/);
});

await test("a keyboard press keeps focus on the row it moved; a mouse click doesn't move focus", async () => {
  await mount(team(["orchestrator", "builder", "infra"]));
  await click("Pin builder", 0);
  assert.equal(document.activeElement, button("Unpin builder"));
  (document.activeElement as HTMLElement).blur();
  await click("Pin infra", 1);
  assert.notEqual(document.activeElement, button("Unpin infra"));
});

await test("unreadable saved pins fall back to the default", async () => {
  await mount(team(["orchestrator", "builder"]));
  await click("Pin builder");
  const key = localStorage.key(0)!;
  for (const bad of ["{", "null", '{"id-builder":"yes"}']) {
    localStorage.setItem(key, bad);
    await mount(team(["orchestrator", "builder"]));
    assert.deepEqual(lists().Pinned, ["orchestrator"]);
  }
});

await GlobalRegistrator.unregister();
console.log(passes + " passed, " + failures + " failed");
if (failures) process.exit(1);

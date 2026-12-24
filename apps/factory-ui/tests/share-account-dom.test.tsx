// "Share with the team" in Settings (task 455), mounted with React in happy-dom (registered for this file only) against a
// fake /api/factory: off at first, on and off again, only the holder's own accounts have it, why some can't be shared, a
// refusal, and the record of who used the account. Synthetic data only.
import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register({ url:"http://localhost/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { default: assert } = await import("node:assert/strict");
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { UIProvider } = await import("../app/ui");
const { default: Settings } = await import("../app/settings");

type Body = Record<string, unknown>;
const HOUR = 3600_000, account = (id: string, provider: string, label: string, holder: string, more: Body = {}): Body => ({ id, provider, label, holder, source: provider === "codex" ? "codex-login" : "setup-token",
  state:"connected", pool:{ eligible:true }, mine:false, canRefresh:false, canDisconnect:false, windows:null, checkedAt:null, usage:"not_reported", live:true, ...more });
let me = "alice", capacity = "team", refusal = "", noRecord = false, sharedEngines: string[] | undefined, accounts: Body[] = [], uses: Record<string, Body[]> = {};
const calls: Body[] = [], sent = (op: string) => calls.filter(c => c.op === op);
globalThis.fetch = (async (_url: unknown, init: RequestInit) => {
  const b = JSON.parse(String(init.body)) as Body, role = me === "alice" ? "owner" : "user";
  calls.push(b);
  switch (b.op) {
    case "factories": return Response.json({ status:"ok", factories:[{ id:"atlas", role }] });
    case "team": return Response.json({ status:"ok", factory:"atlas", viewer:{ principal:"user:" + me, role }, capacity, revision:1,
      members:[{ principal:"user:alice", role:"owner", status:"active" }, { principal:"user:kabir", role:"user", status:"active" }],
      credentials:[], subscriptions:[], models:[], agents:[], accounts, canAdd:{}, ...(sharedEngines ? { sharedEngines } : {}) });
    case "account-share": {
      if (refusal) return Response.json({ error:refusal, code:"not_shareable" }, { status:409 });
      const a = accounts.find(x => x.id === b.id)!;
      if (b.shared) a.shared = true; else delete a.shared;
      return Response.json(a);
    }
    case "account-uses": if (noRecord) return Response.json({ error:"Not allowed here." }, { status:403 });
      return Response.json(uses[String(b.id)] ?? []);
    default: return Response.json({ error:"Not here." }, { status:404 });
  }
}) as typeof fetch;

const settle = (ms = 60) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
let unmount: (() => Promise<void>) | undefined;
async function mount() {
  const box = document.body.appendChild(document.createElement("div")), root = createRoot(box);
  await act(async () => root.render(<UIProvider><Settings project="p1" workspace="Atlas" jobs/></UIProvider>));
  unmount = async () => { await act(async () => root.unmount()); box.remove(); };
  await settle(120);
}
const words = (el: Element) => el.textContent!.replace(/\s+/g, " ");
const row = (label: string) => [...document.querySelectorAll<HTMLElement>("li")].find(li => li.querySelector(`[title="${label}"]`))!;
const share = (label: string) => row(label).querySelector<HTMLElement>("[data-share]");
const toggle = (label: string) => share(label)!.querySelector<HTMLButtonElement>('[role="switch"]')!;
const on = (label: string) => toggle(label).getAttribute("aria-checked");
const press = async (el: HTMLElement) => { await act(async () => el.click()); await settle(120); };
const LIMITS = "Teammates' work uses up this account's limits.";
async function test(name: string, check: () => Promise<void>) {
  calls.length = 0; me = "alice"; capacity = "team"; refusal = ""; noRecord = false; sharedEngines = undefined; uses = {};
  accounts = [account("acc_max", "claude", "alice-max", "user:alice", { mine:true, canShare:true }), account("ms_1", "codex", "kabir-plus", "user:kabir", { source:"member-login" })];
  try { await check(); console.log("PASS", name); } finally { await unmount?.(); unmount = undefined; }
}

await test("off at first; the text says only what sharing costs; on, then off again, one request each", async () => {
  await mount();
  assert.equal(on("alice-max"), "false");
  assert.equal(words(share("alice-max")!), "Share with the team: alice-max" + LIMITS);
  const button = toggle("alice-max"), text = document.getElementById(button.getAttribute("aria-describedby")!)!;
  assert.equal(document.querySelector(`label[for="${button.id}"]`)!.textContent, "Share with the team: alice-max");
  assert.equal(text.textContent, LIMITS);
  assert.doesNotMatch(document.body.textContent!, /permission|Anthropic|OpenAI|approved/i);
  assert.equal(sent("account-share").length, 0, "nothing is sent before a press");
  await press(button);
  assert.deepEqual(sent("account-share"), [{ op:"account-share", project:"p1", factory:"atlas", id:"acc_max", shared:true }]);
  assert.equal(on("alice-max"), "true");
  await press(toggle("alice-max"));
  assert.deepEqual(sent("account-share").map(c => c.shared), [true, false]);
  assert.equal(on("alice-max"), "false");
});
await test("only the holder has the switch: the owner not on a teammate's account, a teammate not on the owner's", async () => {
  accounts[1]!.shared = true;
  await mount();
  assert.ok(share("alice-max") && !share("kabir-plus"), "the owner's own account only");
  assert.match(words(row("kabir-plus")), /kabir · Shared with the team/, "everyone sees that it is shared");
  await unmount!();
  me = "kabir";
  accounts = [account("acc_max", "claude", "alice-max", "user:alice", { shared:true }), account("ms_1", "codex", "kabir-plus", "user:kabir", { source:"member-login", mine:true, canShare:true })];
  await mount();
  assert.ok(share("kabir-plus") && !share("alice-max"), "the teammate's own account only");
  assert.deepEqual([...new Set(sent("account-uses").map(c => c.id))].filter(id => id === "acc_max"), [], "and no record of the owner's account");
});
await test("an account that can't be shared says why, and its switch can't be turned on", async () => {
  accounts = [account("a1", "codex", "in-keychain", "user:alice", { mine:true, canShare:false, shareRefusal:"keychain" }), account("a2", "codex", "work-plan", "user:alice", { mine:true, canShare:false, shareRefusal:"organization" }),
    account("a3", "claude", "older-host", "user:alice", { mine:true })];
  await mount();
  assert.equal(words(share("in-keychain")!).split("in-keychain")[1], "Codex keeps this login in the Keychain, so it can't be shared.");
  assert.equal(words(share("work-plan")!).split("work-plan")[1], "An organization manages this ChatGPT plan, so the account can't be shared.");
  for (const label of ["in-keychain", "work-plan"]) { assert.equal(toggle(label).disabled, true); await press(toggle(label)); }
  assert.equal(sent("account-share").length, 0);
  assert.equal(share("older-host"), null, "an LM that doesn't know sharing has no switch");
});
await test("a refusal shows on the row, and the switch stays off", async () => {
  refusal = "This account's organization manages Claude Code, so it can't be shared.";
  await mount();
  await press(toggle("alice-max"));
  assert.equal(on("alice-max"), "false");
  assert.match(row("alice-max").querySelector('[role="alert"]')!.textContent!, /This account's organization manages Claude Code, so it can't be shared\./);
});
await test("the holder sees who used it and when, also after it is turned off", async () => {
  accounts[0]!.shared = true;
  uses = { acc_max: [{ person:"user:kabir", agent:"builder", at:Date.now() - 2 * HOUR }, { person:"user:kabir", agent:"orchestrator", at:Date.now() - 26 * HOUR }] };
  await mount();
  await press([...share("alice-max")!.querySelectorAll("button")].find(b => /^Who used it/.test(b.textContent!))!);
  const record = () => row("alice-max").querySelector("[data-uses]");
  assert.equal(record()!.querySelector("h3")!.textContent, "Used by teammates");
  assert.deepEqual([...record()!.querySelectorAll("li")].map(li => li.querySelector("span")!.textContent), ["kabir · builder", "kabir · orchestrator"]);
  assert.match(record()!.querySelector("time")!.textContent!, /2\s?h/);
  assert.ok(!Number.isNaN(Date.parse(record()!.querySelector("time")!.dateTime)));
  await press(toggle("alice-max"));
  assert.equal(on("alice-max"), "false");
  assert.equal(record()!.querySelectorAll("li").length, 2);
});
await test("a record that can't be read is said on a shared account only", async () => {
  noRecord = true;
  await mount();
  const details = async () => { const more = row("alice-max").querySelector<HTMLElement>('[aria-haspopup="menu"]')!;
    await act(async () => { more.dispatchEvent(new PointerEvent("pointerdown", { bubbles:true, button:0 })); }); await settle(60);
    await press([...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(x => x.textContent === "Details")!); };
  await details();
  assert.ok(sent("account-uses").length, "it was asked for");
  assert.equal(row("alice-max").querySelector("[data-uses]"), null, "nothing about it on an account that isn't shared");
  await press(toggle("alice-max"));
  assert.match(row("alice-max").querySelector('[data-uses] [role="alert"]')!.textContent!, /Not allowed here/);
});
await test("shared while team jobs are off: the row says nobody can use it yet", async () => {
  accounts[0]!.shared = true; capacity = "personal";
  await mount();
  assert.match(words(share("alice-max")!), /limits\. Nobody can use it until you set Capacity to Team in Teammates\./);
});
await test("a teammate without an account of their own reads that a shared one runs their messages", async () => {
  me = "kabir"; accounts = []; sharedEngines = ["claude"];
  await mount();
  assert.match(document.body.textContent!, /No Claude Code accounts of your own\. Your messages run on one that is shared with the team\./);
});
await GlobalRegistrator.unregister();
process.exit(0);

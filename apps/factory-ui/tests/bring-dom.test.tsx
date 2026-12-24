// "Bring your agents" (task 981) in happy-dom against a fake local server: from the folder to the team's answer, what is
// sent and when, and what a person is told when it doesn't work. The real server, relay and host are in
// packages/cli/test/bring.combined.test.ts. Appearance is out of scope. Invented agents only.
import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register();
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
process.env.TZ = "UTC";

const { default: assert } = await import("node:assert/strict");
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { UIProvider } = await import("../app/ui");
const { default: BringAgents } = await import("../app/bring/bring-agents");
const { BringEntry } = await import("../app/bring/entry");
const { Brought } = await import("../app/tasks/brought");
const { every, lineDiff, outcomeText, readBroughtCard, readContributions } = await import("../lib/bring");
const { decodeDetail } = await import("../lib/tasks");
type Study = import("../lib/bring").Study;
type Draft = import("../lib/bring").Draft;

const joined = { project:{ id:"a".repeat(64), name:"Shop", remotes:["example.invalid/acme/shop"] }, factory:{ id:"shop", name:"Shop" }, owner:{ name:"Olivia" }, me:{ id:"user:greta@example.invalid", name:"Greta" } };
const draft = (id:string, name:string, more:Partial<Draft> = {}):Draft => ({ id, name, does:name + " does it.", jobs:"Jobs about " + id + ".", instructions:"Rules of " + name, skills:[], schedule:[], selected:true, from:"sessions", basedOn:"In 5 sessions.", notes:[], ...more });
const FORMS = draft("forms", "Forms"), NOTES = draft("notes", "Release notes", { selected:false, from:"agent", basedOn:"You already have it.", notes:["Its hooks stay behind."],
  skills:[{ id:"changelog", description:"Collects changes", text:"Run it", files:[{ path:"collect.sh", text:"#!/bin/sh\necho hi\n" }] }], schedule:[{ every:"7d", check:"Look for a release" }] });
const start:Study = { step:"start", checkout:"", engine:"claude", instructions:"", drafts:[], reason:"", talk:[] };
const review:Study = { ...start, step:"review", checkout:"/w/shop", drafts:[FORMS, NOTES], reason:"Forms come back.", past:{ sessions:12, from:"2026-11-02T09:00:00Z", to:"2026-11-18T09:00:00Z" } };

let study:Study, answers:Record<string, (b:Record<string, unknown>) => unknown>, done = 0;
const sent:Record<string, unknown>[] = [], ops = (op:string) => sent.filter(b => b.op === op);
class Refused { constructor(readonly status:number, readonly body:object) {} }
const base:typeof answers = {
  "study-look":() => study,
  "study-choices":() => ({ engines:[{ id:"claude", name:"Claude Code", state:"ready", account:"greta@example.invalid" }, { id:"codex", name:"Codex", state:"signed-out" }], folders:["/w/shop", "/w/shop-two"] }),
  "study-start":b => study = { ...study, step:"studying", checkout:String(b.checkout), instructions:String(b.instructions), running:{ kind:"study", at:Date.now(), phase:"read", read:3, sessions:12 } },
  "study-stop":() => study = { ...start, problem:{ text:"You stopped the study.", fix:"stopped" } },
  "study-edit":b => study = { ...study, drafts:study.drafts.map(d => d.id === b.id ? { ...d, ...b.changes as object } : d) },
  "study-write":b => study = { ...study, talk:[...study.talk, { who:"you", text:String(b.text), about:String(b.about), at:1 }], running:{ kind:"revise", at:Date.now(), phase:"read", read:0, sessions:0, about:String(b.about) } },
  "study-preview":() => ({ contribution:{ version:1, agents:study.drafts.filter(d => d.selected).map(({ id, name, does, jobs, instructions, skills, schedule }) => ({ id, name, does, jobs, instructions, skills, schedule })) }, bytes:2345,
    scripts:study.drafts.filter(d => d.selected && d.skills.length).map(d => ({ agent:d.name, files:["changelog/collect.sh"] })) }),
  "study-sent":b => study = { ...study, step:"sent", sent:{ id:String(b.id), at:1, agents:study.drafts.filter(d => d.selected).map(({ id, name }) => ({ id, name })) } },
  "study-back":b => study = { ...study, step:b.to as "start" },
};
globalThis.fetch = (async (_url:string, init:RequestInit) => {
  const b = JSON.parse(String(init.body)) as Record<string, unknown>;
  sent.push(b);
  const a = answers[b.op === "bring-agents" ? "bring-" + b.action : String(b.op)]?.(b);
  return a instanceof Refused ? Response.json(a.body, { status:a.status }) : Response.json(a ?? {}, { status:a ? 200 : 404 });
}) as typeof fetch;

const settle = (ms = 40) => act(async () => { await new Promise(r => setTimeout(r, ms)); });
let failures = 0, passes = 0, close:(() => Promise<void>) | undefined;
async function show(node:React.ReactNode) {
  const host = document.body.appendChild(document.createElement("main")), root = createRoot(host);
  await act(async () => root.render(<UIProvider>{node}</UIProvider>));
  await settle();
  close = async () => { await act(async () => root.unmount()); host.remove(); document.body.innerHTML = ""; };
}
const open = (s:Study) => { study = s; return show(<BringAgents joined={joined} onDone={() => { done++; }}/>); };
async function test(name:string, check:() => Promise<void>) {
  sent.length = 0; done = 0; answers = { ...base };
  try { await check(); passes++; console.log("PASS", name); }
  catch (e) { failures++; console.log("FAIL", name, "\n  ", (e as Error).stack?.split("\n").slice(0, 8).join("\n   ")); }
  finally { await close?.(); close = undefined; }
}
const text = () => document.body.textContent!, step = () => document.querySelector("[data-step]")!.getAttribute("data-step");
const button = (name:string, within:ParentNode = document) => [...within.querySelectorAll<HTMLButtonElement>("button")].filter(b => (b.getAttribute("aria-label") ?? b.textContent!).trim() === name).at(-1)!;
const click = async (name:string, within?:ParentNode) => { const b = button(name, within); assert.ok(b, "no button " + name + " in " + text()); assert.ok(!b.disabled, name + " is off"); await act(async () => { b.click(); }); await settle(); };
const field = (label:string) => { const l = [...document.querySelectorAll("label")].filter(x => x.textContent!.startsWith(label)).at(-1)!; return document.getElementById(l.htmlFor) as HTMLTextAreaElement; };
const type = async (el:HTMLTextAreaElement | HTMLInputElement, value:string) => act(async () => {
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!.call(el, value); el.dispatchEvent(new Event("input", { bubbles:true })); });
const card = (name:string) => [...document.querySelectorAll<HTMLElement>("li")].find(li => li.querySelector("h3")?.textContent === name)!;

await test("before the study: the folder LM found, the person's own account, their words, and what is read; then it starts with exactly that", async () => {
  await open(start);
  assert.match(text(), /They stay on this Mac\./);
  assert.match(text(), /shop \/w\/shop/);
  assert.ok([...document.querySelectorAll("button")].find(b => /Codex/.test(b.textContent!))!.hasAttribute("disabled"));
  await type(field("What should it focus on?"), "Only my forms");
  await click("Start");
  assert.deepEqual(ops("study-start"), [{ op:"study-start", project:joined.project.id, checkout:"/w/shop", engine:"claude", instructions:"Only my forms" }]);
  assert.equal(step(), "studying");
  assert.match(text(), /Opened 3 of 12 sessions\./);
  assert.match(text(), /You can leave this page or quit LM\. It goes on/);
  await click("Stop");
  assert.equal(step(), "start");
  assert.match(text(), /You stopped the study\. Nothing was sent\./);
  assert.equal(field("What should it focus on?").value, "");
});

await test("without a folder or a sign-in it says what to do, and Start waits", async () => {
  answers["study-choices"] = () => ({ engines:[{ id:"claude", name:"Claude Code", state:"signed-out" }, { id:"codex", name:"Codex", state:"missing" }], folders:[] });
  await open({ ...start, problem:{ text:"Claude Code isn't signed in.", fix:"sign-in" } });
  assert.match(text(), /LM didn't find the project on this Mac\./);
  assert.match(text(), /Claude Code: sign in here\./);
  assert.match(text(), /Codex isn't installed on this Mac\./);
  assert.doesNotMatch(text(), /type “claude”/);
  assert.ok(button("Start").disabled);
  answers["study-choices"] = () => ({ ...base["study-choices"]!({}) as object, folders:[] });
  await click("Check again");
  assert.ok(button("Start").disabled, "a folder is still missing");
  await type(field("Your folder of the project") as unknown as HTMLInputElement, " ~/code/shop ");
  answers["study-start"] = () => new Refused(400, { error:"shop isn't a checkout of this project. Choose the folder with the project's code.", code:"study" });
  await click("Start");
  assert.equal(ops("study-start")[0]!.checkout, "~/code/shop");
  assert.match(text(), /shop isn't a checkout of this project/);
  assert.equal(step(), "start");
  await close!();
  answers["study-choices"] = () => ({ engines:[{ id:"claude", name:"Claude Code", state:"signed-out" }], folders:[] });
  answers["study-start"] = base["study-start"]!;
  await open(start);
  answers["study-choices"] = base["study-choices"]!;
  await click("Check again");
  await click("Start");
  assert.equal(ops("study-start").at(-1)!.checkout, "/w/shop", "what the second look found is chosen");
});

const MAX = "signin-0123456789abcdef", PRO = "signin-fedcba9876543210", CLAUDE = { id:"claude", name:"Claude Code" };
const choice = (words:RegExp) => [...document.querySelectorAll<HTMLButtonElement>("[role=radio]")].find(b => words.test(b.textContent!))!;
const chosen = () => [...document.querySelectorAll("[role=radio][aria-checked=true]")].map(b => b.textContent);

await test("each Claude account in LM is a choice of its own, by its name, and the study starts on exactly that one", async () => {
  const engines = [{ ...CLAUDE, state:"ready", account:"greta@example.invalid" }, { ...CLAUDE, state:"ready", account:"Greta Max", signin:MAX }, { ...CLAUDE, state:"signed-out", account:"Greta Pro", signin:PRO }, { id:"codex", name:"Codex", state:"signed-out" }];
  answers["study-choices"] = () => ({ engines, folders:["/w/shop"] });
  await open(start);
  assert.deepEqual(chosen(), ["Claude Codegreta@example.invalid"], "the Terminal login as before");
  assert.ok(choice(/Greta Pro, signed out/).disabled);
  assert.ok(button("Sign in to Greta Pro again"));
  assert.equal(button("Sign in with Claude"), undefined, "there is one that works");
  await act(async () => { choice(/Greta Max/).click(); });
  await click("Start");
  assert.deepEqual(ops("study-start"), [{ op:"study-start", project:joined.project.id, checkout:"/w/shop", engine:"claude", signin:MAX, instructions:"" }]);
  await close!();
  // The one that the last study ran on is chosen again.
  await open({ ...start, signin:MAX });
  assert.deepEqual(chosen(), ["Claude CodeGreta Max"]);
});

await test("signed out everywhere: Sign in with Claude is on this screen, stays on this Mac, and its account is chosen when it is done", async () => {
  let engines:object[] = [{ ...CLAUDE, state:"signed-out" }, { id:"codex", name:"Codex", state:"missing" }], state = "waiting";
  const view = () => ({ id:"s1", label:"Greta Max", state, url:"https://claude.com/oauth/authorize?code=true", localUrl:"https://claude.com/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A5123%2Fcallback", ...(state === "signed_in" ? { account:MAX } : {}) });
  Object.assign(answers, { "study-choices":() => ({ engines, folders:["/w/shop"] }), "study-signin-start":view, "study-signin-status":view, "study-signin-cancel":() => ({ ...view(), state:"cancelled" }),
    "study-signin-code":() => { state = "signed_in"; engines = [{ ...CLAUDE, state:"ready", account:"Greta Max", signin:MAX }, { id:"codex", name:"Codex", state:"missing" }]; return view(); } });
  await open(start);
  assert.ok(button("Start").disabled);
  await click("Sign in with Claude");
  const dialog = () => document.querySelector<HTMLElement>("[data-usage-signin-dialog]")!;
  assert.match(dialog().textContent!, /LM keeps the sign-in on this Mac and never sends it to the team\./);
  assert.match(dialog().textContent!, /Only you see it\./);
  await type(dialog().querySelector("input")!, "Greta Max");
  await click("Start sign-in", dialog());
  assert.deepEqual(ops("study-signin-start"), [{ op:"study-signin-start", project:joined.project.id, label:"Greta Max" }]);
  assert.ok(dialog().querySelector<HTMLAnchorElement>("a[data-returns=here]")!.href.includes("localhost"));
  // Closing it while it waits leaves nothing behind.
  await click("Cancel sign-in", dialog());
  assert.deepEqual(ops("study-signin-cancel").map(b => b.id), ["s1"]);
  await click("Try again", dialog());
  await click("Start sign-in", dialog());
  await type(dialog().querySelector<HTMLInputElement>("input[name=code]")!, "abc#def");
  await click("Submit", dialog());
  assert.deepEqual(ops("study-signin-code"), [{ op:"study-signin-code", project:joined.project.id, id:"s1", code:"abc#def" }]);
  assert.equal(dialog(), null);
  assert.deepEqual(chosen(), ["Claude CodeGreta Max"]);
  await click("Start");
  assert.equal(ops("study-start")[0]!.signin, MAX);
  assert.ok(sent.every(b => !String(b.op).startsWith("usage-")), "nothing of it goes to the owner's Mac");
});

await test("an account that ran out during the study: it is named, and signing in again keeps it", async () => {
  let ready = false;
  answers["study-choices"] = () => ({ engines:[{ ...CLAUDE, state:ready ? "ready" : "signed-out", account:"Greta Max", signin:MAX }, { id:"codex", name:"Codex", state:"signed-out" }], folders:["/w/shop"] });
  answers["study-signin-start"] = () => { ready = true; return { id:"s2", label:"Greta Max", state:"signed_in", account:MAX }; };
  await open({ ...start, signin:MAX, problem:{ text:"Your Claude sign-in “Greta Max” has run out or was ended. Sign in again, then start here.", fix:"sign-in" } });
  assert.match(text(), /“Greta Max” has run out or was ended/);
  assert.match(text(), /Codex: open Terminal, type “codex login”/);
  await click("Sign in to Greta Max again");
  await click("Start sign-in", document.querySelector("[data-usage-signin-dialog]")!);
  assert.deepEqual(ops("study-signin-start"), [{ op:"study-signin-start", project:joined.project.id, label:"Greta Max", replace:MAX }]);
  assert.deepEqual(chosen(), ["Claude CodeGreta Max"]);
  assert.ok(!button("Start").disabled);
});

await test("the result: one card per agent, own ones marked; choosing shows at once and is kept", async () => {
  await open(review);
  assert.match(text(), /From 12 sessions, Nov 2, 2026 to Nov 18, 2026\./);
  assert.match(card("Forms").textContent!, /Forms does it\.When it gets a job: Jobs about forms\.Based on: In 5 sessions\./);
  assert.match(card("Release notes").textContent!, /Your agent.*1 skill · 1 script · Checks every 7 days.*Its hooks stay behind\./);
  assert.match(text(), /1 of 2 selected/);
  let go = () => {};
  const slow = new Promise<void>(r => { go = r; }), real = globalThis.fetch;
  globalThis.fetch = (async (u:string, i:RequestInit) => { if (String(i.body).includes("study-edit")) await slow; return real(u, i); }) as typeof fetch;
  await act(async () => { button("Bring Release notes").click(); });
  assert.match(text(), /2 of 2 selected/);
  go(); await settle(); globalThis.fetch = real;
  assert.deepEqual(ops("study-edit"), [{ op:"study-edit", project:joined.project.id, id:"notes", changes:{ selected:true } }]);
  answers["study-edit"] = () => new Refused(400, { error:"The setup agent is still busy.", code:"study" });
  await click("Bring Forms");
  assert.match(text(), /The setup agent is still busy\..*2 of 2 selected/s, "a change that didn't work is not shown");
});

await test("the full text can be read and changed, down to a skill's file", async () => {
  await open(review);
  await click("Read or edit", card("Release notes"));
  assert.equal(field("Its instructions").value, "Rules of Release notes");
  assert.ok(button("Save").disabled);
  await type(field("Its instructions"), "New rules");
  await act(async () => { [...document.querySelectorAll<HTMLElement>("[data-slot=collapsible-trigger]")].find(b => /changelog/.test(b.textContent!))!.click(); }); await settle();
  await act(async () => { [...document.querySelectorAll<HTMLElement>("[data-slot=collapsible-trigger]")].find(b => /collect\.sh/.test(b.textContent!))!.click(); }); await settle();
  assert.match(text(), /Script, can be run/);
  await click("Remove this file");
  await act(async () => { document.querySelector<HTMLElement>("[data-slot=sheet-close]")!.click(); }); await settle();
  assert.match(text(), /You have changes that aren't saved\./);
  await click("Save");
  const { changes } = ops("study-edit")[0] as { changes:Draft };
  assert.deepEqual([changes.instructions, changes.skills[0]!.files, "selected" in changes, "id" in changes], ["New rules", [], false, false]);
  assert.equal(document.querySelector("[data-slot=sheet-content][data-state=open]"), null);
});

await test("a note to the setup agent about one of them: the others wait, and its answer stays on the card", async () => {
  await open(review);
  await click("Ask for a change", card("Forms"));
  await type(field("What should be different about Forms?"), "Check the changelog");
  await click("Send to the setup agent", card("Forms"));
  assert.deepEqual(ops("study-write"), [{ op:"study-write", project:joined.project.id, text:"Check the changelog", about:"forms" }]);
  assert.match(card("Forms").textContent!, /You: Check the changelog.*is changing it/);
  assert.ok(button("Bring these agents to the factory").disabled);
  assert.ok(button("Stop the change"));
  const { running:_, ...rest } = study;
  study = { ...rest, talk:[...study.talk, { who:"setup", text:"It reads the changelog now.", about:"forms", at:2 }] };
  await settle(2200);
  assert.match(card("Forms").textContent!, /Setup agent: It reads the changelog now\./);
  assert.ok(!button("Bring these agents to the factory").disabled);
});

await test("only what was shown is sent, once, and a team that can't be reached costs nothing", async () => {
  await open({ ...review, drafts:[FORMS, { ...NOTES, selected:true }] });
  await click("Bring these agents to the factory");
  const dialog = document.querySelector('[role="dialog"]')!;
  assert.match(dialog.textContent!, /This leaves your Mac2 agents, 2,000 characters\. It goes to LM on Olivia's Mac for Shop, and nowhere else\./);
  assert.match(dialog.textContent!, /Release notes1 script/);
  assert.equal(ops("bring-agents").length, 0);
  answers["bring-send"] = () => new Refused(503, { error:"Olivia's Mac is off. LM keeps trying.", code:"owner_offline" });
  await click("Bring these agents to the factory", dialog);
  assert.match(dialog.textContent!, /Olivia's Mac is off or not connected, or LM isn't running there\. Try again when it is back\. Your agents are kept on this Mac\./);
  answers["bring-send"] = () => new Refused(403, { error:"That action isn't available remotely." });
  await click("Try again", dialog);
  assert.match(dialog.textContent!, /The team can't take agents yet\. Olivia has to update LM first\./);
  answers["bring-send"] = () => ({ contribution:{ id:7, sentAt:1, state:"merging", agents:[{ id:"forms", name:"Forms", state:"merging" }, { id:"notes", name:"Release notes", state:"merging" }] } });
  answers["bring-state"] = () => ({ version:1, contributions:[(answers["bring-send"]!({}) as { contribution:object }).contribution] });
  await click("Try again", dialog);
  const last = ops("bring-agents").filter(b => b.action === "send").at(-1)!;
  assert.deepEqual([last.project, last.factory], [joined.project.id, "shop"]);
  assert.deepEqual(last.contribution, (base["study-preview"]!({}) as { contribution:object }).contribution);
  assert.ok(!JSON.stringify(last).includes("In 5 sessions"), "what it is based on stays here");
  assert.deepEqual(ops("study-sent"), [{ op:"study-sent", project:joined.project.id, id:"7" }]);
  assert.equal(step(), "sent");
  assert.match(text(), /FormsBeing merged\. The team's setup agent compares it with the agents that are there\./);
});

await test("after sending: each agent's state in plain words, and all of it can be taken back until the owner decided", async () => {
  const agents = [{ id:"forms", name:"Forms", state:"waiting", agent:{ id:"checkout", name:"Checkout helper" }, why:"One agent for both.", changed:"Only the checkout's forms." }, { id:"notes", name:"Release notes", state:"left_out", agent:{ id:"w", name:"Writer" }, why:"Same rules." }];
  let state = "waiting";
  answers["bring-state"] = () => ({ version:1, contributions:[{ id:7, sentAt:1, state, agents:state === "waiting" ? agents : [{ ...agents[0], state:"merged" }, agents[1]] }, { id:3, sentAt:0, state:"refused", agents:[{ id:"x", name:"Old one", state:"refused" }] }] });
  answers["bring-withdraw"] = b => ({ contribution:{ id:b.id, sentAt:1, state:"withdrawn", agents:[] } });
  await open({ ...review, step:"sent", sent:{ id:"7", at:1, agents:[] } });
  assert.match(text(), /Olivia has one yes or no to give\. Nothing starts before that\./);
  assert.match(card("Forms").textContent!, /Waiting for Olivia's yes, as part of Checkout helper\.The setup agent changed what it does: Only the checkout's forms\.Why: One agent for both\./);
  assert.match(card("Release notes").textContent!, /Left out\. Writer does this already\.Why: Same rules\./);
  assert.match(text(), /Agents you brought before/);
  await click("Take them back");
  state = "in_team";
  await click("Take them back", document.querySelector('[role="alertdialog"]')!);
  assert.deepEqual(ops("bring-agents").filter(b => b.action === "withdraw"), [{ op:"bring-agents", project:joined.project.id, factory:"shop", action:"withdraw", id:7 }]);
  assert.match(text(), /What became of your agents.*Merged into Checkout helper\./s);
  assert.equal(button("Take them back"), undefined);
  await click("Go to Shop");
  assert.equal(done, 1);
});

await test("nothing worth an agent is an answer too, and Settings says where things stand", async () => {
  await open({ ...review, drafts:[], reason:"Your sessions here were single questions." });
  assert.match(text(), /Nothing to bring yetYour sessions here were single questions\./);
  assert.equal(button("Bring these agents to the factory"), undefined);
  await close!();
  for (const [s, line, name] of [[start, /You choose what is sent/, "Bring your agents"], [review, /ready for you to look at/, "Open"], [{ ...review, step:"sent" }, /See what became of them/, "Open"]] as const) {
    study = s as Study; let opened = 0;
    await show(<BringEntry joined={joined} open={() => { opened++; }}/>);
    assert.match(text(), line); await click(name); assert.equal(opened, 1);
    await close!();
  }
});

const part = (more:object) => ({ brought:[{ id:"forms", name:"Forms" }], action:"add", agent:{ id:"forms", name:"Forms" }, does:"Cares for forms.", jobs:"Jobs about forms.", watches:false, role:"general", summary:"", instructions:"All rules",
  before:null, skills:[], dropped:[], removed:[], checks:null, why:"Nobody does it.", changed:null, rewritten:false, ...more });
await test("the owner's ticket shows every text that takes effect: new, changed line by line, scripts and what is left out", async () => {
  const task = { id:3, revision:1, title:"Greta brings 3 agents", status:"in_progress", message:{ state:"you" } };
  const raw = { task, request:{ text:"x" }, brought:{ from:"Greta", state:"waiting", parts:[
    part({ action:"leave", agent:{ id:"w", name:"Writer" }, brought:[{ id:"n", name:"Notes" }], why:"Same rules." }),
    part({ action:"change", agent:{ id:"c", name:"Checkout helper" }, summary:"Also the forms.", before:{ revision:4, instructions:"Keep one\nOld line\nKeep two" }, instructions:"Keep one\nNew line\nKeep two", changed:"Only the checkout's.", removed:["old-skill"] }),
    part({ checks:[{ every:"1d", check:"Compare the rows" }], skills:NOTES.skills, dropped:["big-skill"] })] } };
  // The local server decodes the host's answer, and the page decodes that.
  const detail = decodeDetail(JSON.parse(JSON.stringify(decodeDetail(raw))))!;
  await show(<Brought card={detail.brought!}/>);
  const t = text();
  assert.match(t, /What Greta bringsThis is all that takes effect with your yes, word for word\./);
  assert.ok(t.indexOf("New agent") < t.indexOf("Changes") && t.indexOf("Checkout helper") < t.indexOf("Left out"));
  assert.match(t, /Forms New agent1 script.*All rules.*Every day: Compare the rows.*Skills that don't come alongbig-skill/s);
  assert.deepEqual([...document.querySelectorAll("[data-line]")].map(l => l.getAttribute("data-line")), ["same", "out", "in", "same"]);
  assert.match(t, /The setup agent changed what it does: Only the checkout's\..*Skills that goold-skill/s);
  assert.equal(decodeDetail({ task, brought:undefined })!.brought, undefined);
  assert.equal(decodeDetail({ task, brought:{ state:"unknown", parts:[] } })!.brought, undefined);
});

await test("differences, times and answers of another version", async () => {
  assert.deepEqual(lineDiff("a\nb\nc", "a\nc\nd").map(l => l.kind[0] + l.text), ["sa", "ob", "sc", "id"]);
  assert.deepEqual(lineDiff("same", "same"), [{ kind:"same", text:"same" }]);
  const long = Array.from({ length:3000 }, (_, i) => "a" + i).join("\n"), other = long.replaceAll("a", "b");
  assert.deepEqual([lineDiff(long, other).length, lineDiff(long + "\nend", other + "\nend").at(-1)!.kind], [6000, "same"]);
  assert.deepEqual([every("1d"), every("30m"), every("later")], ["Every day", "Every 30 minutes", "later"]);
  assert.equal(readContributions({ error:"no" }), null);
  assert.deepEqual(readContributions({ contributions:[{ id:"x" }, null, { id:1, state:"new" }] }), []);
  assert.equal(readBroughtCard({ from:"x", state:"waiting" }), null);
  assert.equal(outcomeText({ id:"a", name:"A", state:"in_team", agent:{ id:"a", name:"a" } }, "Olivia"), "In the team.");
});

GlobalRegistrator.unregister();
console.log(passes + " passed, " + failures + " failed");
process.exit(failures ? 1 : 0);

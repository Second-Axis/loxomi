// Task 993: joining a team in LM.app, and a team's project in the window. The real join screen and Page in happy-dom, against a
// stub of the local /api/factory route. What the server does with these ops is in team-join.test.ts. Synthetic fixtures only.
import { GlobalRegistrator } from "@happy-dom/global-registrator";

const NativeStream = ReadableStream;
GlobalRegistrator.register({ url: "http://localhost/" });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { default: assert } = await import("node:assert/strict");
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { UIProvider } = await import("../app/ui");
const { default: Page } = await import("../app/page");
const { default: JoinTeam, Welcome } = await import("../app/join/join");

type Body = Record<string, unknown>;
const joined = { project: { id: "t1", name: "atlas", remotes: [] }, factory: { id: "atlas", name: "atlas" }, owner: { name: "Sam" }, me: { id: "user:kabir@acme.com", name: "Kabir" } };
const step = { id: "j1", state: "waiting", url: "https://accounts.google.com/o/oauth2/v2/auth?x=1", email: "kabir@acme.com", address: "factory.acme.com" };
const calls: Body[] = [];
let answers: Record<string, (body: Body) => { status?: number; body: unknown }> = {};
const enc = new TextEncoder(), line = (v: unknown) => enc.encode(JSON.stringify(v) + "\n");
const chat = { sessionId: "id-kabir", running: false, role: "driver", events: 1, members: 1, streams: 0 };
const local: Record<string, () => unknown> = {
  session: () => ({ mode: "owner", teams: true }),
  projects: () => [{ id: "p1", name: "notes" }, { id: "t1", name: "atlas", team: joined }],
  directory: () => ({ workers: [{ name: "orchestrator-kabir", label: "Orchestrator · Kabir", agentId: "id-kabir", running: false, paused: false, description: "Coordinates", queued: 0,
    interrupted: 0, failed: 0, mode: "on-demand", intervalMinutes: null, access: "builtin", you: true }], sessions: [chat] }),
  detail: () => ({ role: "driver", streams: [{ streamId: "main", running: false, queued: 0, task: null }], questions: [], approvals: [], choice: null }),
};
globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
  const body: Body = JSON.parse(init?.body ?? "{}"), op = String(body.op);
  calls.push(body);
  if (op === "events") return { ok: true, status: 200, body: new NativeStream<Uint8Array>({ start(c) { c.enqueue(line({ type: "live" })); } }) };
  const a = answers[op]?.(body) ?? (local[op] ? { body: local[op]!() } : { status: 404, body: { error: "Fixture: not answered." } });
  return { ok: (a.status ?? 200) < 400, status: a.status ?? 200, json: async () => a.body };
}) as unknown as typeof fetch;

const settle = (ms = 40) => act(async () => { await new Promise(done => setTimeout(done, ms)); });
async function until(check: () => unknown, what: string) {
  for (let i = 0; i < 80 && !check(); i++) await settle();
  assert.ok(check(), "timed out waiting for " + what + ". The page: " + document.body.textContent!.slice(0, 400));
}
let unmount: (() => Promise<void>) | undefined;
async function show(node: React.ReactNode, address = "/") {
  await unmount?.();
  sessionStorage.clear(); localStorage.clear(); calls.length = 0; history.replaceState(null, "", address);
  const el = document.body.appendChild(document.createElement("div")), root = createRoot(el);
  await act(async () => root.render(<UIProvider>{node}</UIProvider>));
  unmount = async () => { await act(async () => root.unmount()); el.remove(); };
  await settle();
}
const text = () => document.body.textContent!;
const heading = () => document.querySelector("h1")?.textContent?.trim();
const control = (name: string) => [...document.querySelectorAll<HTMLElement>("button, a")].find(b => (b.getAttribute("aria-label") ?? b.textContent!.trim()) === name);
async function click(name: string) { const b = control(name); assert.ok(b, name + " is offered. The page: " + text().slice(0, 300)); await act(async () => b.click()); await settle(); }
const sent = (op: string) => calls.filter(c => c.op === op);
async function paste(code: string) {
  const field = document.querySelector("textarea")!;
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, code); field.dispatchEvent(new Event("input", { bubbles: true })); });
}
async function test(name: string, check: () => Promise<void>) { answers = {}; await check(); console.log("PASS", name); }

await test("code, Google, in: the person sees whom the code is for and where it goes before Google opens", async () => {
  let now: Body = step;
  answers = { "join-start": () => ({ body: step }), "join-step": () => ({ body: now }) };
  await show(<JoinTeam/>, "/join");
  assert.equal(heading(), "Join a team");
  assert.equal((control("Continue") as HTMLButtonElement).disabled, true, "nothing to send yet");
  await paste("Join atlas in LM:\nlm1_abc");
  await click("Continue");
  assert.deepEqual(sent("join-start"), [{ op: "join-start", code: "Join atlas in LM:\nlm1_abc" }]);
  assert.equal(heading(), "Sign in with Google");
  assert.match(text(), /kabir@acme\.com.*factory\.acme\.com/s);
  const link = control("Sign in with Google") as HTMLAnchorElement;
  assert.deepEqual([link.href, link.target, link.rel], [step.url, "_blank", "noreferrer"]);
  await click("Sign in with Google");
  assert.match(text(), /Waiting for Google/);
  now = { ...step, state: "joining", url: undefined };
  await until(() => heading() === "Joining…", "the owner's Mac to be asked");
  now = { ...step, state: "joined", url: undefined, joined };
  await until(() => heading() === "You're in, Kabir", "the end");
  assert.equal(document.activeElement?.tagName === "TEXTAREA", false);
  assert.match(text(), /runs on Sam's Mac/);
  assert.ok(control("Just join") && control("Bring your agents"));
});

await test("a refused code says why; only what can work is offered again", async () => {
  let start: { status?: number; body: unknown } = { status: 400, body: { error: "That isn't a code for LM.", code: "bad_code" } };
  const failed = (code: string, message: string) => ({ ...step, state: "failed", url: undefined, error: { code, message } });
  answers = { "join-start": () => start, "join-retry": () => ({ body: step }), "join-cancel": () => ({ body: {} }) };
  await show(<JoinTeam/>, "/join");
  await paste("hello"); await click("Continue");
  const alert = document.querySelector('[role="alert"]')!;
  assert.equal(alert.textContent, "That isn't a code for LM.");
  assert.ok(document.querySelector("textarea")!.getAttribute("aria-describedby")!.split(" ").includes(alert.id), "the field points to it");
  start = { body: failed("enrollment_invalid", "This code was used already.") };
  await click("Continue");
  assert.equal(document.querySelector('[role="alert"]')!.textContent, "This code was used already.");
  assert.equal(control("Try again"), undefined, "a used code stays used");
  await click("Use another code");
  assert.equal(heading(), "Join a team");
  start = { body: failed("owner_offline", "Sam's Mac is off.") };
  await paste("lm1_abc"); await click("Continue"); await click("Try again");
  assert.deepEqual(sent("join-retry"), [{ op: "join-retry", id: "j1" }]);
  assert.equal(heading(), "Sign in with Google");
  await click("Cancel");
  assert.ok(sent("join-cancel").length >= 1);
});

await test("both choices lead into the project; without a way to bring agents, only opening it is offered", async () => {
  let opened = 0;
  await show(<Welcome joined={joined} open={() => { opened++; }} Bring={({ onDone }) => <button onClick={onDone}>Done bringing</button>}/>);
  await click("Just join");
  await click("Bring your agents");
  await click("Done bringing");
  assert.equal(opened, 2);
  await show(<Welcome joined={joined} open={() => { opened++; }} Bring={null}/>);
  assert.equal(control("Bring your agents"), undefined);
  await click("Open atlas");
  assert.equal(opened, 3);
});

await test("a team's project stands beside the person's own, marked with whose it is, and has no controls of this Mac", async () => {
  answers = { "team-now": () => ({ body: { state: "ok" } }) };
  await show(<Page/>, "/?project=t1");
  await until(() => sent("events").length, "the chat to open");
  assert.deepEqual(sent("events").map(c => [c.project, c.session]), [["t1", "id-kabir"]]);
  assert.match(text(), /Team project on Sam's Mac/);
  assert.match(text(), /Signed in as kabir@acme\.com/);
  assert.equal(sent("host-stats").length, 0, "nothing about the load of a host on this Mac");
  await click("Add project");
  assert.ok(control("Join a team"), "another team is joined from here too");
});

await test("the person's own project is as before, and says nothing about a team", async () => {
  await show(<Page/>, "/?project=p1");
  await until(() => sent("events").length, "the chat to open");
  assert.equal(sent("team-now").length, 0);
  assert.doesNotMatch(text(), /Team project on|Signed in as/);
});

await test("leaving asks once, and offers to take it off this Mac when the owner's Mac is away", async () => {
  answers = { "team-now": () => ({ body: { state: "ok" } }), "team-leave": b => b.here ? { body: { left: true } } : { status: 503, body: { error: "Sam's Mac is off.", code: "owner_offline" } } };
  await show(<Page/>, "/?project=t1");
  await until(() => control("Leave this team"), "the way out");
  await click("Leave this team");
  assert.match(document.querySelector('[role="dialog"]')!.textContent!, /new code from Sam\. Your own projects don't change/);
  await click("Leave team");
  assert.deepEqual(sent("team-leave"), [{ op: "team-leave", project: "t1", confirm: "t1" }]);
  assert.match(document.querySelector('[role="dialog"]')!.textContent!, /Sam's Mac is off\..*Sam still sees you as a teammate/);
  await click("Remove from this Mac");
  assert.deepEqual(sent("team-leave")[1], { op: "team-leave", project: "t1", confirm: "t1", here: true });
});

await test("the project list's Leave opens the project with the question, once", async () => {
  answers = { "team-now": () => ({ body: { state: "ok" } }) };
  await show(<Page/>, "/?project=t1&leave=1");
  await until(() => document.querySelector('[role="dialog"]'), "the question");
  assert.match(document.querySelector('[role="dialog"]')!.textContent!, /Leave atlas\?/);
  assert.equal(new URLSearchParams(location.search).has("leave"), false);
  assert.equal(sent("team-leave").length, 0, "nothing happens before the answer");
  // A narrow window has no sidebar until it's opened. The question shows all the same.
  const wide = innerWidth, happy = (window as unknown as { happyDOM: { setViewport(v: { width: number }): void } }).happyDOM;
  happy.setViewport({ width: 500 });
  try {
    await show(<Page/>, "/?project=t1&leave=1");
    await until(() => document.querySelector('[role="dialog"]')?.textContent?.includes("Leave atlas?"), "the question in a narrow window");
    assert.equal(document.querySelector("#navigation"), null);
  } finally { await act(async () => happy.setViewport({ width: wide })); }
});

await test("removed by the owner: the project is gone from the window at once, with the reason and the ways on", async () => {
  let now: Body = { state: "ok" };
  answers = { "team-now": () => ({ body: now }), "team-check": () => ({ body: now }), "team-leave": () => ({ body: { left: true } }) };
  await show(<Page/>, "/?project=t1");
  await until(() => sent("events").length, "the chat to open");
  now = { state: "team_ended", message: "Sam removed you from this team. To come back, ask Sam for a new code." };
  await until(() => heading() === "You're no longer in atlas", "the removal");
  assert.equal(document.querySelector("nav"), null, "no agents, no chats");
  assert.match(text(), /ask Sam for a new code/);
  assert.equal((control("Enter a new code") as HTMLAnchorElement).getAttribute("href"), "/join");
  await click("Check again");
  assert.equal(sent("team-check").length, 1);
  await click("Remove from this Mac");
  assert.equal(heading(), "atlas is off this Mac");
});

await test("an ended Google sign-in is renewed in place, without a code; a Mac that is away leaves the project on screen", async () => {
  let now: Body = { state: "signin_needed", message: "Your Google sign-in ended." }, at: Body = step;
  answers = { "team-now": () => ({ body: now }), "join-again": () => ({ body: at }), "join-step": () => ({ body: at }), "join-cancel": () => ({ body: {} }) };
  await show(<Page/>, "/?project=t1");
  await until(() => heading() === "Sign in again", "the question");
  await click("Sign in with Google");
  assert.deepEqual(sent("join-again"), [{ op: "join-again", team: "t1" }]);
  assert.match(text(), /Sign in as kabir@acme\.com/);
  at = { ...step, state: "joined", url: undefined, joined }; now = { state: "ok" };
  await until(() => sent("events").length, "the project to open again");
  now = { state: "owner_offline", message: "Sam's Mac is off." };
  await settle(2700);
  assert.ok(document.querySelector("nav"), "the project stays");
});

await unmount?.();
await GlobalRegistrator.unregister();

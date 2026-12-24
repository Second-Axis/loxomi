import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { UIProvider } from "../app/ui";
import Monitors, { MonitorsView } from "../app/monitors";
import { bridge } from "./as-owner";
import { decodeMonitor, decodeMonitors, heldMonitor, outcomeText, relative, type Monitor, type MonitorList } from "../lib/monitors";
import { projects } from "../lib/projects";
import { Sessions } from "../lib/session";

// Synthetic data only, shaped like backend-lead's #432 contract (docs/monitors.md, 08ab5e5).
async function test(name:string, check:() => Promise<void> | void) { await check(); console.log("PASS", name); }
const H = 3_600_000, NOW = 1_800_000_000_000;
const render = (node:React.ReactNode) => renderToStaticMarkup(<UIProvider>{node}</UIProvider>).replace(/<style[^>]*>[\s\S]*?<\/style>/g, "");
const caps = { canPause:true, canResume:true, canRemove:true };
const raw = (over:Record<string, unknown> = {}) => ({
  id:"mon_1", worker:"orchestrator", reason:"every five hours check CI\nand report failures", schedule:{ kind:"every", everyMs:5 * H },
  scheduleText:"Every 5 hours", state:"active", nextWakeAt:NOW + 4 * H, lastWakeAt:NOW - 2 * H,
  lastOutcome:{ at:NOW - 2 * H, status:"ok" }, createdBy:{ kind:"agent", id:"orchestrator" },
  createdAt:NOW - 10 * H, updatedAt:NOW - 2 * H, revision:3, caps, ...over,
});
const view = (list:MonitorList | undefined, extra:Partial<Parameters<typeof MonitorsView>[0]> = {}) =>
  render(<MonitorsView list={list} error="" now={NOW} pending={null} errors={{}} notice="" change={() => {}} retry={() => {}} {...extra}/>);
const ok = (...monitors:Monitor[]):MonitorList => ({ status:"ok", monitors });

await test("an active Every 5 hours monitor shows reason, schedule, state, next wake and last outcome in words", () => {
  const m = decodeMonitor(raw())!;
  const html = view(ok(m));
  assert.match(html, /<section aria-labelledby="monitors-heading">/);
  assert.match(html, /<h3[^>]*id="monitors-heading"[^>]*>Monitors<\/h3>/);
  assert.match(html, /every five hours check CI\nand report failures/, "reason kept verbatim and wraps");
  assert.match(html, />Every 5 hours</);
  assert.match(html, />Active</);
  assert.match(html, /Next wake <time dateTime="2027-01-15T12:00:00.000Z" title="[^"]+">in 4 h<\/time>/);
  assert.match(html, /title="[^"]+"[^>]*>Ran 2 h ago</);
  assert.match(html, />Pause</);
  assert.match(html, />Remove</);
  assert.doesNotMatch(html, />Resume</);
});

await test("a paused monitor shows Paused, next wake — and a Resume control", () => {
  const html = view(ok(decodeMonitor(raw({ state:"paused", nextWakeAt:null, lastOutcome:{ at:NOW - H, status:"skipped_paused" } }))!));
  assert.match(html, />Paused</);
  assert.match(html, /Next wake —/);
  assert.match(html, />Resume</);
  assert.doesNotMatch(html, />Pause</);
  assert.match(html, />Skipped, paused</);
});

await test("a monitor held for attribution reads as held, keyed on the reason prefix only (#1140)", () => {
  // Synthetic, in the host's shape: skipped_paused with a reason starting "initiator_unattributed:".
  const held = "initiator_unattributed: kept and paused because the host could not prove whose work created it.";
  assert.equal(outcomeText({ at:NOW, status:"skipped_paused", reason:held }, NOW), heldMonitor);
  assert.equal(heldMonitor, "Held: started before attribution. Resume to run it for you.");
  // Only the prefix: still held. Different wording after the prefix: still held.
  assert.equal(outcomeText({ at:NOW, status:"skipped_paused", reason:"initiator_unattributed:" }, NOW), heldMonitor);
  assert.equal(outcomeText({ at:NOW, status:"skipped_paused", reason:"initiator_unattributed: other words" }, NOW), heldMonitor);
  // An ordinary pause, with or without a reason, and near-misses of the prefix: "Skipped, paused".
  for (const reason of [undefined, "", "paused by owner", "initiator_unattributed", "Initiator_unattributed: x",
    " initiator_unattributed: x", "note: initiator_unattributed: x"])
    assert.equal(outcomeText({ at:NOW, status:"skipped_paused", ...(reason === undefined ? {} : { reason }) }, NOW),
      "Skipped, paused", JSON.stringify(reason));
  // A non-string reason, passed directly or through the decoder (which drops it): an ordinary pause.
  for (const reason of [42, null, true, { code:"initiator_unattributed:" }, ["initiator_unattributed:"]]) {
    assert.equal(outcomeText({ at:NOW, status:"skipped_paused", reason } as never, NOW), "Skipped, paused", JSON.stringify(reason));
    const m = decodeMonitor(raw({ state:"paused", nextWakeAt:null, lastOutcome:{ at:NOW - H, status:"skipped_paused", reason } }))!;
    assert.equal(outcomeText(m.lastOutcome, NOW), "Skipped, paused");
  }
  // The prefix only matters on skipped_paused.
  assert.equal(outcomeText({ at:NOW, status:"failed", reason:held }, NOW), "Failed: " + held);
  assert.equal(outcomeText({ at:NOW, status:"skipped_busy", reason:held }, NOW), "Skipped, agent was busy");
  // Through the decoder and the existing view: held copy, Paused, and the Resume control that adopts it.
  const m = decodeMonitor(raw({ state:"paused", nextWakeAt:null, lastOutcome:{ at:NOW - H, status:"skipped_paused", reason:held } }))!;
  const html = view(ok(m));
  assert.match(html, />Held: started before attribution\. Resume to run it for you\.</);
  assert.doesNotMatch(html, />Skipped, paused</);
  assert.match(html, />Paused</);
  assert.match(html, />Resume</);
});

await test("outcomes and one-shot schedules read in words", () => {
  assert.equal(outcomeText({ at:NOW, status:"skipped_busy" }, NOW), "Skipped, agent was busy");
  assert.equal(outcomeText({ at:NOW, status:"failed", reason:"inbox full" }, NOW), "Failed: inbox full");
  assert.equal(outcomeText({ at:NOW, status:"failed" }, NOW), "Failed");
  assert.equal(outcomeText(null, NOW), "Not run yet");
  assert.deepEqual([relative(NOW + 30 * 60_000, NOW), relative(NOW - 3 * 86_400_000, NOW), relative(NOW + 10_000, NOW)],
    ["in 30 min", "3 d ago", "in less than a minute"]);
  const once = decodeMonitor(raw({ schedule:{ kind:"once", at:NOW + 5 * H }, scheduleText:"Once at 2027-01-15T13:00:00.000Z" }))!;
  assert.match(view(ok(once)), />Once on Jan 15, 2027[^<Z]+</, "a one-time wake-up in local time, never the raw timestamp");
});

await test("empty, unsupported, unknown agent, loading and offline states", () => {
  assert.match(view(ok()), /No monitors\. Agents can schedule their own recurring checks\./);
  assert.match(view({ status:"unsupported", message:"This host doesn't support monitors yet. Update lm." }), /This host doesn&#x27;t support monitors yet\. Update lm\./);
  assert.match(view(undefined), /role="status"[^>]*>.*Loading monitors/s);
  assert.match(view({ status:"agent_not_found", message:"This agent isn't on the host any more." }), /This agent isn&#x27;t on the host any more\./);
  assert.equal(render(<Monitors project="alpha" agent="orchestrator" member/>), "", "members get no section and no request");
  const offline = view(undefined, { error:"Host unavailable. Check lm agents status." });
  assert.match(offline, /role="alert"/);
  assert.match(offline, /Couldn&#x27;t load monitors\. Host unavailable/);
  assert.match(offline, /> Retry<\/button>/);
});

await test("caps hide controls; only an explicit true grants one", () => {
  const none = decodeMonitor(raw({ caps:{ canPause:"yes", canRemove:1 } }))!;
  assert.deepEqual(none.caps, { canPause:false, canResume:false, canRemove:false });
  const html = view(ok(none));
  assert.doesNotMatch(html, />Pause<|>Resume<|>Remove</);
  const pauseOnly = view(ok(decodeMonitor(raw({ caps:{ canPause:true } }))!));
  assert.match(pauseOnly, />Pause</);
  assert.doesNotMatch(pauseOnly, />Remove</);
  assert.doesNotMatch(view(ok(decodeMonitor(raw({ state:"paused", nextWakeAt:null, caps:{ canPause:true } }))!)), />Resume</,
    "resuming needs canResume");
});

await test("pending and failure keep the row: controls disabled, error in words", () => {
  const m = decodeMonitor(raw())!;
  const html = view(ok(m), { pending:m.id, errors:{ [m.id]:"Changed elsewhere. The latest version is shown." } });
  assert.match(html, /every five hours check CI/, "row stays");
  assert.match(html, /<button[^>]*disabled=""[^>]*>(?:(?!<\/button>).)*Saving…/s);
  assert.match(html, /role="alert"[^>]*>Changed elsewhere\. The latest version is shown\./);
});

await test("decoder keeps exactly the contract's fields and drops malformed rows", () => {
  const list = decodeMonitors({ version:1, monitors:[raw({ secret:"x", worker:"orchestrator", ownerToken:"t" }), raw({ id:"../x" }),
    raw({ state:"weird" }), raw({ schedule:{ kind:"cron" } }), null] });
  assert.equal(list.length, 1);
  assert.deepEqual(Object.keys(list[0]!).sort(), ["caps", "createdAt", "createdBy", "id", "lastOutcome", "lastWakeAt", "nextWakeAt",
    "reason", "revision", "schedule", "scheduleText", "state", "updatedAt", "worker"]);
  assert.equal(decodeMonitor(raw({ lastOutcome:{ at:NOW, status:"exploded" } }))!.lastOutcome, null);
});

// --- Bridge wire: owner bearer only, exact payloads, conflict and unsupported paths ------
const [alpha] = projects(JSON.stringify({ Alpha:"/fixtures/alpha" }));
const OWNER = "owner_alpha_monitor_fixture";
type Call = { path:string; method:string; auth:string | null; body?:unknown };
const calls:Call[] = [];
let host:"current" | "old" = "current";
let rows:Record<string, unknown>[] = [];
async function transport(url:string, init:RequestInit) {
  const req = new Request(url, init), u = new URL(req.url);
  const body = req.method === "PATCH" ? await req.json() : undefined;
  calls.push({ path:u.pathname, method:req.method, auth:req.headers.get("authorization"), body });
  const json = (v:unknown, status = 200) => Response.json(v, { status });
  if (req.headers.get("authorization") !== "Bearer " + OWNER) return json({ error:"Owner required" }, 403);
  if (host === "old") return new Response("Not found", { status:404 });
  if (u.pathname === "/monitors") return json({ version:1, monitors:rows, ownerToken:OWNER });
  const m = u.pathname.match(/^\/agents\/([^/]+)\/monitors(?:\/([^/]+))?$/);
  if (!m) return json({ error:"nope", code:"not_routed" }, 404);
  if (m[1] !== "orchestrator") return json({ error:"Agent not found", code:"agent_not_found" }, 404);
  if (!m[2]) return json({ version:1, monitors:rows, ownerToken:OWNER });
  const row = rows.find(r => r.id === m[2]);
  if (!row) return json({ error:"Monitor not found", code:"not_found" }, 404);
  if (req.method === "DELETE") { rows = rows.filter(r => r !== row); return json({ removed:row.id }); }
  const b = body as { paused:boolean; revision?:number };
  if (b.revision !== undefined && b.revision !== row.revision) return json({ error:"The monitor changed.", code:"stale" }, 409);
  Object.assign(row, { state:b.paused ? "paused" : "active", nextWakeAt:b.paused ? null : NOW + 5 * H, revision:(row.revision as number) + 1 });
  return json({ monitor:row });
}
const store = new Sessions();
async function run(op:string, extra:Record<string, unknown> = {}, cookie = "") {
  const res = await bridge(new Request("http://127.0.0.1:3410/api/factory", {
    method:"POST", body:JSON.stringify({ op, project:alpha!.id, ...extra }),
    headers:{ host:"127.0.0.1:3410", origin:"http://127.0.0.1:3410", "x-factory":"1", "content-type":"application/json", ...(cookie ? { cookie } : {}) },
  }), () => { throw new Error("no sockets"); }, async () => ({ base:"http://127.0.0.1:4301", token:OWNER }), () => [alpha!], transport, store);
  const text = await res.text();
  return { status:res.status, json:text ? JSON.parse(text) : null, text };
}
const A = { agent:"orchestrator" };

await test("list: owner bearer, agent-scoped route, exact allowlist; no token or extra fields reach the browser", async () => {
  rows = [raw()]; host = "current"; calls.length = 0;
  const r = await run("monitors", A);
  assert.equal(r.status, 200);
  assert.deepEqual(calls.at(-1), { path:"/agents/orchestrator/monitors", method:"GET", auth:"Bearer " + OWNER, body:undefined });
  assert.equal(r.json.status, "ok");
  assert.deepEqual(r.json.monitors, [decodeMonitor(raw())]);
  assert.doesNotMatch(r.text, new RegExp(OWNER));
  assert.equal((await run("monitors", { agent:"nobody" })).json.status, "agent_not_found");
  for (const bad of [{ agent:"../x" }, { agent:"orchestrator", extra:1 }, { agent:"" }]) assert.equal((await run("monitors", bad)).status, 400);
});

await test("all agents (task 668): no agent reads GET /monitors; name, own and slowed marks pass; a change still names its agent", async () => {
  rows = [raw({ workerName:"Fix the read-me", self:"idea", slowed:7 }), raw({ id:"mon_2", worker:"setup", self:null })];
  const r = await run("monitors");
  assert.deepEqual(calls.at(-1), { path:"/monitors", method:"GET", auth:"Bearer " + OWNER, body:undefined });
  assert.deepEqual(r.json.monitors.map((m:Monitor) => [m.worker, m.workerName, m.self, m.slowed]),
    [["orchestrator", "Fix the read-me", true, 7], ["setup", undefined, undefined, undefined]]);
  for (const op of ["monitor-pause", "monitor-remove"]) assert.equal((await run(op, { id:"mon_1", paused:true })).status, 400);
  host = "old";
  assert.equal((await run("monitors")).json.status, "unsupported");
  host = "current";
});

await test("all agents: each row names its agent and says when the agent set it itself and when LM slowed it", () => {
  const html = view(ok(...decodeMonitors({ monitors:[raw({ workerName:"Fix the read-me", self:"idea", slowed:7 }), raw({ id:"mon_2", workerName:"Setup" })] })), { all:true });
  assert.match(html, /<h3[^>]*>Fix the read-me<\/h3>/);
  assert.match(html, /<h3[^>]*>Setup<\/h3>/);
  assert.equal(html.match(/data-slot="badge"/g)?.length, 2, "only the first row has marks");
  assert.match(html, />Set by the agent itself</);
  assert.match(html, />Slowed down, its last 7 wake-ups did nothing</);
  assert.match(html, /They may set their own, for any reason\./);
  assert.doesNotMatch(html, /data-slot="separator"/, "the list stands alone");
  assert.doesNotMatch(view(ok(decodeMonitor(raw())!)), /data-slot="badge"|They may set/, "an agent's own section is as before");
});

await test("pause, resume and remove send exact payloads with the seen revision", async () => {
  rows = [raw()]; calls.length = 0;
  const paused = await run("monitor-pause", { ...A, id:"mon_1", paused:true, revision:3 });
  assert.deepEqual(calls.at(-1), { path:"/agents/orchestrator/monitors/mon_1", method:"PATCH", auth:"Bearer " + OWNER, body:{ paused:true, revision:3 } });
  assert.equal(paused.json.monitor.state, "paused");
  assert.equal(paused.json.monitor.nextWakeAt, null);
  const resumed = await run("monitor-pause", { ...A, id:"mon_1", paused:false, revision:4 });
  assert.deepEqual(calls.at(-1)!.body, { paused:false, revision:4 });
  assert.equal(resumed.json.monitor.state, "active");
  const removed = await run("monitor-remove", { ...A, id:"mon_1" });
  assert.deepEqual(calls.at(-1), { path:"/agents/orchestrator/monitors/mon_1", method:"DELETE", auth:"Bearer " + OWNER, body:undefined });
  assert.deepEqual(removed.json, { removed:"mon_1" });
  for (const bad of [{ ...A, id:"mon_1", paused:"yes" }, { ...A, id:"mon_1", paused:true, revision:-1 }, { ...A, id:"a/b", paused:true }])
    assert.equal((await run("monitor-pause", bad)).status, 400);
});

await test("conflict: a stale revision is a state, not an error, so the row stays and refetches", async () => {
  rows = [raw({ revision:7 })];
  const stale = await run("monitor-pause", { ...A, id:"mon_1", paused:true, revision:3 });
  assert.equal(stale.status, 200);
  assert.deepEqual(stale.json, { stale:true, message:"Changed elsewhere. The latest version is shown." });
  assert.equal((rows[0] as { state:string }).state, "active", "the stale write did not land");
  assert.deepEqual((await run("monitor-remove", { ...A, id:"gone_1" })).json, { gone:true, message:"This monitor no longer exists." });
});

await test("unsupported: a host without the route (404, no code) reads as an older lm", async () => {
  host = "old";
  assert.deepEqual((await run("monitors", A)).json, { status:"unsupported", message:"This host doesn't support monitors yet. Update lm." });
  const write = await run("monitor-pause", { ...A, id:"mon_1", paused:true });
  assert.equal(write.status, 404);
  assert.match(write.json.error, /doesn't support monitors yet/);
  host = "current";
});

await test("members never reach monitors: the member branch refuses the ops with no owner fallback", async () => {
  // A member cookie is only minted by sign-in; an unknown one is signed-out and refused before dispatch.
  const before = calls.length;
  const r = await run("monitors", A, "lxf_member=not-a-session");
  assert.ok(r.status === 401 || r.status === 403, "refused: " + r.status);
  assert.ok(calls.slice(before).every(c => c.auth !== "Bearer " + OWNER), "the owner bearer is never used for a member request");
  const src = await Bun.file(new URL("../lib/bridge.ts", import.meta.url)).text();
  const memberBranch = src.slice(src.indexOf("Member browsers never use the owner's token"));
  assert.doesNotMatch(memberBranch, /monitorOps|monitors\(/, "no monitor route in the member branch");
});

// --- M3 (#1573): the section on shadcn parts and Tailwind tokens, no Mantine markup --------
const noMantine = (html:string) => assert.doesNotMatch(html, /mantine-|data-mantine/, "no Mantine markup");
const between = (html:string, start:string, end:string) => html.slice(html.indexOf(start), html.indexOf(end, html.indexOf(start)) + end.length);

await test("M3 loading and load error: spinner icon is decoration, the words are the status; Retry sits in the alert", () => {
  const loading = view(undefined);
  noMantine(loading);
  assert.match(loading, /<p class="[^"]*flex items-center gap-2 text-sm text-muted-foreground[^"]*" role="status"><svg[^>]*aria-hidden="true"[^>]*>/);
  assert.match(loading, /<svg[^>]*class="lucide lucide-loader-circle animate-spin motion-reduce:animate-none"/);
  assert.match(loading, /<\/svg> Loading monitors…<\/p>/, "the text stays as the status");
  const failed = view(undefined, { error:"Host unavailable." });
  noMantine(failed);
  const alert = between(failed, '<div class="flex flex-wrap items-center gap-2" role="alert">', "</div>");
  assert.match(alert, /<p class="[^"]*text-sm text-muted-foreground[^"]*">Couldn&#x27;t load monitors\. Host unavailable\.<\/p>/);
  assert.match(alert, /lucide-lm-wifi-alert icon-bad.*<button[^>]*data-app=""[^>]*>.*lucide-rotate-cw.*Retry<\/button>/s, "the app/ui Button on shadcn");
});

await test("M3 non-ok, empty, notice and stale line keep their roles and words", () => {
  const unsupported = view({ status:"unsupported", message:"This host doesn't support monitors yet. Update lm." });
  assert.match(unsupported, /<p class="[^"]*text-sm text-muted-foreground[^"]*" role="status">This host doesn&#x27;t support monitors yet\. Update lm\.<\/p>/);
  const empty = view(ok());
  assert.match(empty, /<p class="[^"]*text-sm text-muted-foreground[^"]*">No monitors\. Agents can schedule their own recurring checks\.<\/p>/);
  assert.doesNotMatch(empty, /<ul/);
  const m = decodeMonitor(raw())!;
  const notice = view(ok(m), { notice:"That monitor was already removed." });
  assert.match(notice, /<p class="[^"]*text-xs[^"]*" role="status">That monitor was already removed\.<\/p>/);
  const stale = view(ok(m), { error:"Host unavailable." });
  assert.match(stale, /<p class="[^"]*text-xs text-muted-foreground[^"]*" role="alert"><svg [^>]*lucide-lm-wifi-alert.*?<\/svg>Showing the last loaded monitors\. Host unavailable\.<\/p>/);
  assert.match(stale, /every five hours check CI/, "the last list stays");
  for (const html of [unsupported, empty, notice, stale]) noMantine(html);
});

await test("M3 list: a separator, the heading, a bare ul of rows (active, paused, no caps) with aria-hidden dots and a row error", () => {
  const active = decodeMonitor(raw())!;
  const paused = decodeMonitor(raw({ id:"mon_2", state:"paused", nextWakeAt:null, reason:"weekly digest" }))!;
  const bare = decodeMonitor(raw({ id:"mon_3", caps:{}, reason:"watch the deploy queue" }))!;
  const html = view(ok(active, paused, bare), { errors:{ mon_2:"Changed elsewhere. The latest version is shown." } });
  noMantine(html);
  assert.match(html, /^<section aria-labelledby="monitors-heading"><div[^>]*data-slot="separator"[^>]*class="[^"]*my-4[^"]*"/, "shadcn Separator, md rhythm");
  assert.match(html, /<div class="flex flex-col gap-3"><h3 id="monitors-heading" class="m-0 text-sm font-semibold">Monitors<\/h3>/);
  assert.match(html, /<ul class="m-0 flex list-none flex-col gap-4 p-0">/, "no bullets, padding or margin");
  assert.equal((html.match(/<li class="m-0 flex list-none flex-col gap-1 p-0">/g) ?? []).length, 3);
  assert.match(html, /<p class="m-0 text-sm whitespace-pre-wrap \[overflow-wrap:anywhere\]">every five hours check CI\nand report failures<\/p>/);
  assert.equal((html.match(/<span class="text-muted-foreground" aria-hidden="true">·<\/span>/g) ?? []).length, 9, "three dots a row, hidden");
  assert.match(html, /<span class="font-medium">Active<\/span>/);
  assert.match(html, /<span class="font-medium">Paused<\/span>/);
  assert.match(html, /<span class="text-muted-foreground \[overflow-wrap:anywhere\]" title="[^"]+">Ran 2 h ago<\/span>/);
  const rows = html.split("<li ").slice(1);
  assert.match(rows[0]!, />Pause<\/button>/);
  assert.match(rows[0]!, />Remove<\/button>/);
  assert.match(rows[1]!, />Resume<\/button>/);
  assert.match(rows[1]!, /<p class="m-0 text-xs" role="alert">Changed elsewhere\. The latest version is shown\.<\/p>/, "the row error stays on its row");
  assert.doesNotMatch(rows[2]!, /<button/, "no caps, no controls");
  assert.doesNotMatch(rows[2]!, /flex flex-wrap items-center gap-2"><button/);
});

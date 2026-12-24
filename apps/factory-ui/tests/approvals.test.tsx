import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { UIProvider } from "../app/ui";
import Approvals, { ApprovalDetails, ApprovalsView, mergeRows, type RowState } from "../app/approvals";
import { bridge } from "./as-owner";
import { decodeApprovalList, settledCode, type ApprovalList, type PendingApproval } from "../lib/approvals";
import { projects } from "../lib/projects";
import { Sessions } from "../lib/session";

// Synthetic data only, shaped like backend-lead's #685 rev 8 contract (51dc9d3, server.approvals.test.ts).
async function test(name:string, check:() => Promise<void> | void) { await check(); console.log("PASS", name); }
const render = (n:React.ReactNode) => renderToStaticMarkup(<UIProvider>{n}</UIProvider>).replace(/<style[^>]*>[\s\S]*?<\/style>/g, "");
const SECRET = "ghp_abcdefghijklmnopqrstuvwxyz0123";
const row = (over:Record<string, unknown> = {}) => ({ id:"apr_1", sessionId:"s_w1", worker:"queue-runtime", capability:"bash",
  requester:"user:aakash", tool:"bash", intent:"run the release check", confirmation:true, requestedAt:1765670000000,
  details:"deploy --token=[redacted] && echo ok", ...over });
const scoped = (...approvals:Record<string, unknown>[]) => ({ version:1, factory:"software-factory", approvals });
const decode = (...items:Record<string, unknown>[]) => {
  const l = decodeApprovalList(scoped(...items));
  assert.equal(l.status, "ok");
  return l.status === "ok" ? l.approvals : [];
};
const ok = (approvals:PendingApproval[]):ApprovalList => ({ status:"ok", factory:"software-factory", approvals });
const view = (list:ApprovalList | undefined, extra:Partial<Parameters<typeof ApprovalsView>[0]> = {}) => render(
  <ApprovalsView list={list} rows={list?.status === "ok" ? list.approvals : []} error="" states={{}} message=""
    decide={() => {}} retry={() => {}} {...extra}/>);

await test("a row leads with worker, reason and action; host details sit behind a closed disclosure; task only when sent", () => {
  const [a] = decode(row());
  const html = view(ok([a!]));
  assert.match(html, /<section aria-labelledby="approvals-heading"/);
  assert.match(html, /<h2[^>]*id="approvals-heading"[^>]*>Waiting on you<\/h2>/);
  assert.match(html, /aria-label="1 pending"/);
  assert.match(html, /<ul[^>]*aria-labelledby="approvals-heading"/, "list semantics");
  const worker = html.indexOf(">queue-runtime<"), reason = html.indexOf("run the release check"), action = html.indexOf("Action: bash");
  assert.ok(worker > 0 && reason > worker && action > reason, "worker, then reason, then action");
  // shadcn Collapsible: a named trigger, closed by default, and the closed content isn't in the DOM.
  assert.match(html, /<button[^>]*data-slot="collapsible-trigger"[^>]*aria-expanded="false"[^>]*>.*?Technical details<\/button>/);
  assert.doesNotMatch(html, /deploy --token/, "collapsed by default");
  const open = render(<ApprovalDetails details={a!.details!} defaultOpen/>);
  assert.match(open, /aria-expanded="true"/);
  assert.match(open, /data-slot="collapsible-content"[^>]*><pre[^>]*>deploy --token=\[redacted\] &amp;&amp; echo ok<\/pre>/);
  assert.doesNotMatch(html, />#\d+</, "no task line when the host sends none (not derived)");
  assert.match(view(ok(decode(row({ task:612 })))), />#612</);
  assert.match(html, /aria-label="Approve bash for queue-runtime"/);
  assert.match(html, /aria-label="Deny bash for queue-runtime"/);
  assert.match(view(ok(decode(row({ tool:"deploy", capability:"policy:deploy" })))), /aria-label="Approve deploy \(policy:deploy\) for queue-runtime"/);
});

await test("#158 a native CLI action shows the host's full preview open: the command and its cwd, or the file and change", () => {
  const command = "cd relay && node release.mjs --header 'Authorization: [hidden]' \\\n  --zip web-" + "x".repeat(400) + ".zip";
  const preview = "cwd: /Users/alex/work/relay\n$ " + command;
  const [bash] = decode(row({ tool:"claude.Bash", capability:"native:claude.Bash", intent:"Release the relay", details:command.slice(0, 199) + "…",
    preview:preview + "\u0007\n\n" }));
  // Line breaks kept, control text and trailing space stripped, nothing cut below the 4000-character host bound.
  assert.equal(bash!.preview, preview);
  const html = view(ok([bash!]));
  assert.match(html, /Action: claude\.Bash \(native:claude\.Bash\)/);
  assert.match(html, /<pre aria-label="What queue-runtime will run"[^>]*>cwd: \/Users\/alex\/work\/relay\n\$ cd relay &amp;&amp; node release\.mjs/);
  assert.ok(html.includes("x".repeat(400) + ".zip</pre>"), "the whole command, not the 200-character summary");
  assert.doesNotMatch(html, /Technical details/, "shown open, not behind a disclosure");
  assert.doesNotMatch(html, /fields: preview/);
  const [write] = decode(row({ tool:"claude.Write", capability:"native:claude.Write", details:"/srv/app/config.ts",
    preview:"Write /srv/app/config.ts\nCreate or replace with 2 lines (40 bytes):\nexport const a = 1;\nexport const b = 2;" }));
  assert.match(view(ok([write!])), /<pre aria-label="What queue-runtime will run"[^>]*>Write \/srv\/app\/config\.ts\nCreate or replace with 2 lines \(40 bytes\):/);
  // Objects are refused and the bound holds.
  assert.equal(decode(row({ preview:{ command:"curl" } }))[0]!.preview, undefined);
  assert.equal(decode(row({ preview:"y".repeat(5000) }))[0]!.preview!.length, 4000);
});

await test("raw input never renders: only the host's summary string, objects refused, control text stripped", () => {
  const [a] = decode(row({ details:{ command:"curl", token:SECRET }, input:{ token:SECRET }, intent:"deploy\u0007 now" }));
  assert.equal(a!.details, undefined);
  assert.equal(a!.reason, "deploy now");
  const html = view(ok([a!]));
  assert.doesNotMatch(html, new RegExp(SECRET));
  assert.doesNotMatch(html, /Technical details/);
  assert.deepEqual(Object.keys(a!).sort(), ["capability", "confirmation", "id", "reason", "requestedAt", "sessionId", "tool", "worker"]);
});

await test("every live row the host lists is shown (no UI filtering); malformed rows dropped; an unscoped older list is never shown", () => {
  const list = decode(row(), row({ id:"apr_2", sessionId:"s_w2", worker:"kabir", tool:"read", details:"cat settings.json" }),
    row({ id:"../x" }), row({ id:"apr_4", worker:"" }), row({ id:"apr_5", tool:"" }));
  assert.deepEqual(list.map(a => [a.id, a.worker]), [["apr_1", "queue-runtime"], ["apr_2", "kabir"]]);
  assert.match(view(ok(list)), /aria-label="2 pending"/);
  const older = decodeApprovalList({ approvals:[{ id:"apr_1", sessionId:"s_w1", tool:"bash", capability:"bash", requester:"user:aakash" }] });
  assert.deepEqual(older, { status:"unsupported", message:"This host version doesn't list approvals here yet. Open the agent marked Needs approval to decide." });
});

// #1851 (Aakash #1850): the Orchestrator's banner is gone when there is nothing to decide. No section,
// card, heading, placeholder or reserved space; a failed load is a compact Alert with Retry instead.
const bare = (html:string) => html.replace(/^<div[^>]*data-mantine[^>]*>|<\/div>$/g, "");
await test("loading, empty and unsupported render nothing; members get nothing", () => {
  const empty = render(<></>);
  for (const [name, html] of [["loading", view(undefined)], ["empty list", view(ok([]))],
    ["older host", view(decodeApprovalList({ approvals:[] }))]] as const) {
    assert.equal(html, empty, name + ": nothing beyond the provider's own markup");
    assert.doesNotMatch(html, /<section|data-slot="card"|Waiting on you|Nothing waiting|Loading approvals|pending"|This host version/, name);
  }
  assert.equal(render(<Approvals project="alpha" member/>), "", "members get no section and no request");
});

await test("a failed load with nothing to show is a compact Alert with Retry, never the Waiting on you card", () => {
  const failed = view(undefined, { error:"Host unavailable. Check lm agents status." });
  assert.match(failed, /data-slot="alert" role="alert"/, "shadcn Alert");
  assert.match(failed, /Couldn&#x27;t load approvals\. Host unavailable/);
  assert.match(failed, /data-slot="alert-action"[^>]*><button[^>]*>.*? Retry<\/button>/);
  assert.doesNotMatch(failed, /<section|data-slot="card"|Waiting on you|aria-label="\d+ pending"/);
  // A refresh that fails after an empty list may be hiding new approvals: the same compact Alert.
  const stale = view(ok([]), { error:"Host unavailable." });
  assert.match(stale, /Couldn&#x27;t refresh approvals\. Host unavailable/);
  assert.doesNotMatch(stale, /<section|data-slot="card"|Waiting on you/);
  // With rows on screen, the card keeps them and says they are the last loaded list.
  const [a] = decode(row());
  const kept = view(ok([a!]), { error:"Host unavailable." });
  assert.match(kept, /<section aria-labelledby="approvals-heading"/);
  assert.match(kept, /Showing the last loaded list\. Host unavailable/);
  assert.match(kept, /aria-label="Approve bash for queue-runtime"/);
});

await test("a decision's confirmation outlives its row without the heading, count or empty text", () => {
  const html = view(ok([]), { message:"Approved bash for queue-runtime once." });
  assert.match(html, /<section class="approvals[^"]*"><div data-slot="card"/, "the section has no heading to name it");
  assert.match(html, /role="status" aria-live="polite"><p[^>]*>Approved bash for queue-runtime once\.<\/p>/);
  assert.doesNotMatch(html, /Waiting on you|aria-label="\d+ pending"|Nothing waiting|<ul|<button/);
  // The live region is the same element either way: first in the card content, after an optional header.
  const [a] = decode(row());
  const withRow = view(ok([a!]), { message:"Approved bash for queue-runtime once." });
  const region = /<div data-slot="card-content"[^>]*><div role="status" aria-live="polite">/;
  assert.match(html, region);
  assert.match(withRow, region);
});

await test("deciding disables both buttons; already decided, no longer waiting and errors read distinctly", () => {
  const [a, b] = decode(row(), row({ id:"apr_2", sessionId:"s_w2", worker:"kabir" }));
  const states:Record<string, RowState> = { apr_1:{ kind:"pending", resolution:"approved" }, apr_2:{ kind:"error", text:"You can't resolve this approval." } };
  const html = view(ok([a!, b!]), { states });
  const first = html.slice(html.indexOf(">queue-runtime<"), html.indexOf(">kabir<"));
  assert.equal(first.match(/<button[^>]*disabled=""/g)?.length, 2, "both buttons disabled while deciding");
  assert.match(first, /Approving…/);
  assert.match(html, /aria-busy="true"/);
  const second = html.slice(html.indexOf(">kabir<"));
  assert.match(second, /role="alert"[^>]*><div data-slot="alert-description"[^>]*>You can&#x27;t resolve this approval\./, "403 is an error, not settled");
  assert.doesNotMatch(second, /Already decided|No longer waiting/);
  assert.doesNotMatch(second, /<button[^>]*disabled=""/, "the row can be tried again");
  for (const [code, words] of [["already_resolved", "Already decided"], ["stale", "No longer waiting"], ["not_pending", "Already decided or no longer waiting"]]) {
    const out = view(ok([a!]), { states:{ apr_1:{ kind:"settled", code } } });
    assert.match(out, new RegExp('role="status"[^>]*><svg [^>]*lucide-info.*?</svg>' + words + "\\.<"), code);
    assert.doesNotMatch(out, />Approve</, "a settled row offers no decision");
    assert.match(out, /aria-label="0 pending"/);
  }
  assert.match(view(ok([a!]), { states:{ apr_1:{ kind:"done", resolution:"denied" } } }), /Denied once\./);
  assert.match(view(ok([a!]), { message:"Approved bash for queue-runtime once." }), /role="status" aria-live="polite"><p[^>]*>Approved bash for queue-runtime once\./);
  assert.match(html, /data-slot="card"/);
  assert.match(html, /data-slot="badge"[^>]*aria-label="0 pending"|aria-label="\d pending"/);
  assert.deepEqual(["already_resolved", "stale", "not_pending", "mismatch", "forbidden", "unknown", "factory_not_found", undefined].map(settledCode),
    ["already_resolved", "stale", "not_pending", undefined, undefined, undefined, undefined, undefined]);
});

await test("polling never wipes a row mid-decision; settled rows go on the next refresh; order is stable", () => {
  const [a, b, c] = decode(row(), row({ id:"apr_2", sessionId:"s_w2", worker:"kabir" }), row({ id:"apr_3", sessionId:"s_w3", worker:"mira" }));
  const shown = [a!, b!];
  assert.deepEqual(mergeRows(shown, [b!], { apr_1:{ row:a! } }, 5).map(r => r.id), ["apr_1", "apr_2"], "deciding row kept though the host dropped it");
  assert.deepEqual(mergeRows(shown, [b!], { apr_1:{ row:a!, until:5 } }, 5).map(r => r.id), ["apr_1", "apr_2"], "kept until a refresh after settling");
  assert.deepEqual(mergeRows(shown, [b!], { apr_1:{ row:a!, until:5 } }, 6).map(r => r.id), ["apr_2"], "removed on refresh");
  assert.deepEqual(mergeRows(shown, [c!, b!, a!], {}, 1).map(r => r.id), ["apr_1", "apr_2", "apr_3"], "new rows append; existing order holds");
});

// --- Bridge: owner bearer only, scoped list, host-sourced checks, codes passed through -------------
const [alpha, beta, legacy] = projects(JSON.stringify({ Alpha:"/fixtures/alpha", Beta:"/fixtures/beta", Legacy:"/fixtures/legacy" }));
const OWNER_A = "owner_alpha_approvals_fixture", OWNER_B = "owner_beta_approvals_fixture", MEMBER = "member_bearer_approvals_0001";
const hosts:Record<string, { base:string; token:string }> = {
  [alpha!.id]:{ base:"http://127.0.0.1:4401", token:OWNER_A }, [beta!.id]:{ base:"http://127.0.0.1:4402", token:OWNER_B },
  [legacy!.id]:{ base:"http://127.0.0.1:4403", token:OWNER_A },
};
const factoryOf:Record<string, string> = { "4401":"software-factory", "4402":"other-factory" };
type Call = { port:string; path:string; method:string; auth:string | null; body?:unknown };
const calls:Call[] = [];
let live:Record<string, Record<string, unknown>[]> = {}, decided:Record<string, string> = {}, notWaiting = new Set<string>(), forceStatus:[number, string] | null = null;
async function transport(url:string, init:RequestInit) {
  const req = new Request(url, init), u = new URL(req.url), auth = req.headers.get("authorization");
  const body = req.method === "POST" ? await req.json().catch(() => undefined) as Record<string, unknown> : undefined;
  calls.push({ port:u.port, path:u.pathname + u.search, method:req.method, auth, body });
  const json = (v:unknown, status = 200) => Response.json(v, { status });
  if (u.pathname === "/auth") return json({ token:MEMBER, principal:"user:kabir" });
  if (auth === "Bearer " + MEMBER && u.pathname === "/factories") return json({ factories:[{ id:"software-factory", role:"user" }] });
  const owner = ((u.port === "4401" || u.port === "4403") && auth === "Bearer " + OWNER_A) || (u.port === "4402" && auth === "Bearer " + OWNER_B);
  if (!owner) return json({ error:"Only the owner can list this Factory's approvals", code:"forbidden" }, 403);
  if (u.pathname === "/approvals/pending") {
    // An older host ignores ?scope and returns the unscoped list with raw-ish fields.
    if (u.port === "4403") return json({ approvals:[{ id:"apr_old", sessionId:"s_plain", capability:"bash", requester:"user:aakash", tool:"bash" }] });
    return json({ version:1, factory:factoryOf[u.port], approvals:live[u.port] ?? [], ownerToken:OWNER_A });
  }
  const m = u.pathname.match(/^\/approvals\/([^/]+)\/resolve$/);
  if (m && req.method === "POST") {
    if (forceStatus) return json({ error:"host " + forceStatus[1], code:forceStatus[1] }, forceStatus[0]);
    const list = live[u.port] ?? [];
    const a = list.find(x => x.id === m[1]);
    if (decided[m[1]!]) return json({ error:"already decided", code:"already_resolved", resolution:decided[m[1]!] }, 409);
    if (!a) return json({ error:"unknown approval", code:"unknown" }, 404);
    if (body!.sessionId !== a.sessionId) return json({ error:"approval belongs to another session", code:"mismatch" }, 409);
    if (body!.factory !== factoryOf[u.port]) return json({ error:"Factory not found", code:"factory_not_found" }, 404);
    if (notWaiting.has(m[1]!)) return json({ error:"no turn is waiting", code:"stale" }, 409);
    decided[m[1]!] = String(body!.resolution);
    live[u.port] = list.filter(x => x !== a);
    return json({ resolved:body!.resolution });
  }
  return json({ error:"not found" }, 404);
}
const store = new Sessions();
async function run(op:string, extra:Record<string, unknown> = {}, cookie = "", project = alpha!.id) {
  const res = await bridge(new Request("http://127.0.0.1:3410/api/factory", {
    method:"POST", body:JSON.stringify({ op, project, ...extra }),
    headers:{ host:"127.0.0.1:3410", origin:"http://127.0.0.1:3410", "x-factory":"1", "content-type":"application/json", ...(cookie ? { cookie } : {}) },
  }), () => { throw new Error("no sockets"); }, async p => hosts[p.id]!, () => [alpha!, beta!, legacy!], transport, store);
  const text = await res.text();
  return { status:res.status, json:text ? JSON.parse(text) : null, text, cookies:res.headers.getSetCookie() };
}
const reset = () => {
  calls.length = 0; decided = {}; notWaiting = new Set(); forceStatus = null;
  live = { "4401":[row({ input:{ token:SECRET } }), row({ id:"apr_2", sessionId:"s_w2", worker:"kabir", tool:"read" })],
    "4402":[row({ id:"apr_beta", sessionId:"s_b1", worker:"other-worker" })] };
};
const resolves = () => calls.filter(c => c.path.endsWith("/resolve"));

await test("list: the scoped route with the owner bearer; allowlisted rows; no token or raw input; older host unsupported", async () => {
  reset();
  const r = await run("approvals");
  assert.equal(r.status, 200);
  assert.deepEqual(calls.map(c => [c.port, c.path, c.auth]), [["4401", "/approvals/pending?scope=factory", "Bearer " + OWNER_A]]);
  assert.equal(r.json.factory, "software-factory");
  assert.deepEqual(r.json.approvals.map((a:PendingApproval) => [a.id, a.worker]), [["apr_1", "queue-runtime"], ["apr_2", "kabir"]]);
  assert.doesNotMatch(r.text, new RegExp(SECRET + "|" + OWNER_A + "|apr_beta"));
  assert.deepEqual((await run("approvals", {}, "", legacy!.id)).json, { status:"unsupported", message:"This host version doesn't list approvals here yet. Open the agent marked Needs approval to decide." });
  assert.equal((await run("approvals", { extra:1 })).status, 400);
});

await test("decide: exact id with the host's sessionId and Factory, requireLive, once; a duplicate is refused (409 not_pending) with no second delivery", async () => {
  reset();
  const r = await run("approval-decide", { id:"apr_2", resolution:"denied" });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json, { resolved:"denied" });
  assert.deepEqual(resolves().map(c => [c.port, c.path, c.auth, c.body]), [["4401", "/approvals/apr_2/resolve", "Bearer " + OWNER_A,
    { resolution:"denied", sessionId:"s_w2", factory:"software-factory", requireLive:true }]]);
  const again = await run("approval-decide", { id:"apr_2", resolution:"approved" });
  assert.equal(again.status, 409);
  assert.equal(again.json.code, "not_pending", "no longer listed: refused before the host");
  assert.equal(resolves().length, 1, "no second delivery");
  for (const bad of [{ id:"apr_1", resolution:"maybe" }, { id:"a/b", resolution:"approved" },
    { id:"apr_1", resolution:"approved", sessionId:"s_w2" }, { id:"apr_1", resolution:"approved", scope:"standing" }])
    assert.equal((await run("approval-decide", bad)).status, 400, JSON.stringify(bad));
  assert.equal(resolves().length, 1, "the browser can't choose the session, Factory or scope");
});

await test("races are settled outcomes with the host's words: already_resolved, stale; errors stay errors", async () => {
  reset();
  decided.apr_1 = "approved"; // decided elsewhere after the list was read
  const dup = await run("approval-decide", { id:"apr_1", resolution:"denied" });
  assert.deepEqual([dup.status, dup.json], [409, { error:"Already decided", code:"already_resolved" }]);
  reset(); notWaiting.add("apr_1");
  const stale = await run("approval-decide", { id:"apr_1", resolution:"approved" });
  assert.deepEqual([stale.status, stale.json], [409, { error:"No longer waiting", code:"stale" }]);
  assert.equal(live["4401"]!.length, 2, "a stale request is not decided");
  for (const [status, code] of [[403, "forbidden"], [409, "mismatch"], [404, "factory_not_found"], [404, "unknown"], [400, "invalid"]] as const) {
    reset(); forceStatus = [status, code];
    const r = await run("approval-decide", { id:"apr_1", resolution:"approved" });
    assert.deepEqual([r.status, r.json.code], [status, code], code + " stays an error");
    assert.equal(settledCode(r.json.code), undefined);
  }
});

await test("other-Factory ids are refused before any resolve, and the other Factory's request is untouched", async () => {
  reset();
  for (const id of ["apr_beta", "apr_missing"]) assert.equal((await run("approval-decide", { id, resolution:"approved" })).status, 409, id);
  assert.equal(resolves().length, 0);
  assert.equal(live["4402"]!.length, 1);
  const betaList = await run("approvals", {}, "", beta!.id);
  assert.deepEqual(betaList.json.approvals.map((a:PendingApproval) => a.id), ["apr_beta"], "each Factory sees only its own");
});

await test("members are refused for both ops; the owner bearer is never used for them", async () => {
  reset();
  const signIn = await run("sign-in", { enrollmentToken:"enroll-approvals-fixture-1234" }); // gitleaks:allow (fake test fixture)
  assert.equal(signIn.status, 200, signIn.text);
  const cookie = signIn.cookies.map(c => c.split(";")[0]).join("; ");
  calls.length = 0;
  for (const [op, extra] of [["approvals", {}], ["approval-decide", { id:"apr_1", resolution:"approved" }]] as const)
    assert.equal((await run(op, extra, cookie)).status, 403, op);
  assert.ok(calls.every(c => c.auth !== "Bearer " + OWNER_A && c.auth !== "Bearer " + OWNER_B));
  assert.equal(resolves().length, 0);
});

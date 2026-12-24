import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";
import { Sheet } from "@/components/ui/sheet";
import { UIProvider } from "../app/ui";
import Tasks, { QueueState } from "../app/tasks/tasks";
import { Columns, HistoryList, PagedHistory, TaskCard, cardLabel } from "../app/tasks/board";
import { ActivityEntry, DetailBody, DetailHeader, RenameTitle, describe } from "../app/tasks/detail";
import { assigneeOptions, NONE } from "../app/tasks/create";
import { editDraft, newDraft, sendReply, updateTask } from "../app/tasks/actions";
import type { Change } from "../app/tasks/use-queue";
import {
  boardCards, capNames, decodeBoard, decodeDetail, decodeTask, historyPage, links, statusLabel,
  type Caps, type TaskDetail, type TaskSummary,
} from "../lib/tasks";
import fixture from "./fixtures/queue.json";
// queue-runtime's #595 producer fixture (a9d587a), byte for byte.
import feed from "./fixtures/task-queue-feed.json";

// Synthetic data only. Assertions read rendered markup; no browser, no visuals.
const render = (children:React.ReactNode) =>
  renderToStaticMarkup(<UIProvider>{children}</UIProvider>).replace(/<style[^>]*>[\s\S]*?<\/style>/g, "");
const all = (value:boolean) => Object.fromEntries(capNames.map(n => [n, value])) as Caps;
let n = 100;
const make = (over:Partial<TaskSummary> & Record<string, unknown> = {}) => decodeTask({
  id:++n, revision:1, title:"Task " + n, assignee:"frontend-lead", requester:{ kind:"user", id:"aakash" }, status:"queued",
  urgency:"normal", tags:[], parent:null, children:[], related:[], createdAt:"2026-12-01T00:00:00.000Z",
  updatedAt:"2026-12-01T00:00:00.000Z", ...over,
})!;
const cardIds = (html:string) => [...html.matchAll(/data-task-card="(\d+)"/g)].map(m => Number(m[1]));
const between = (html:string, id:string) => {
  const start = html.indexOf('aria-labelledby="' + id + '"');
  assert.ok(start >= 0, "missing section " + id);
  return html.slice(start, html.indexOf("</section>", start));
};
const PARTS = ["result", "order", "linked", "discussion", "details"];
// One collapsed part of the ticket, by its name in the markup.
const part = (html:string, id:string) => {
  const start = html.indexOf('data-part="' + id + '"');
  assert.ok(start >= 0, "missing part " + id);
  const next = html.indexOf("data-part=", start + 10);
  return html.slice(start, next < 0 ? undefined : next);
};
const noop = () => {};
const body = (detail:TaskDetail, known:TaskSummary[] = [], caps = all(false), extra:Record<string, unknown> = {}) =>
  render(<DetailBody detail={detail} known={known} workers={fixture.workers} caps={caps} pending={false} notice={null}
    conflict={null} draft={newDraft()} open={noop} update={noop} reapply={noop} dismiss={noop} setDraft={noop} reply={noop} parts={PARTS} {...extra}/>);

{
  const open = [make({ status:"queued" }), make({ status:"in_progress" }), make({ status:"blocked" })];
  const done = Array.from({ length:60 }, (_, i) => make({ status:i % 7 ? "done" : "cancelled", updatedAt:"2026-12-0" + (1 + (i % 9)) + "T00:00:00.000Z" }));
  const html = render(<Columns open={open} openTask={noop}/>);
  assert.deepEqual(cardIds(html).sort(), open.map(t => t.id).sort(), "all 3 open cards render");
  // Even a mixed list can't put closed work on the board.
  assert.deepEqual(cardIds(render(<Columns open={[...done, ...open]} openTask={noop}/>)).sort(), open.map(t => t.id).sort());
  assert.doesNotMatch(html, /Done|Cancelled/);
  for (const label of ["Working", "Waiting for other work"]) assert.match(html, new RegExp('<section aria-labelledby="task-col-[a-z]+"[^>]*><h3[^>]*><svg(?:(?!</svg>).)*</svg> ' + label));
  assert.equal(html.match(/<ul[^>]*aria-labelledby="task-col-/g)?.length, 2, "each column is a labelled list");
  assert.match(between(html, "task-needs-you"), /Nothing needs you\./, "what needs the owner is always there, also when it is nothing");
  assert.ok(html.indexOf("task-needs-you") < html.indexOf("task-col-"), "and comes first");
  console.log("PASS 3 open + 60 closed: every open card renders and no closed task reaches the board");

  const page1 = render(<HistoryList tasks={[...open, ...done]} shown={20} more={noop} openTask={noop}/>);
  const rows = cardIds(page1);
  assert.equal(rows.length, 20);
  assert.ok(!rows.some(id => open.some(t => t.id === id)), "history holds closed work only");
  const sorted = historyPage(done, 60).items;
  assert.deepEqual(rows, sorted.slice(0, 20).map(t => t.id), "newest first");
  assert.ok(sorted.every((t, i) => i === 0 || sorted[i - 1]!.updatedAt >= t.updatedAt));
  assert.match(page1, />Show more</);
  assert.match(page1, /Showing 20 of 60 closed tasks/);
  const page3 = render(<HistoryList tasks={done} shown={60} more={noop} openTask={noop}/>);
  assert.equal(cardIds(page3).length, 60);
  assert.doesNotMatch(page3, /Show more/);
  assert.match(render(<HistoryList tasks={open} shown={20} more={noop} openTask={noop}/>), /No finished or cancelled tasks yet/);
  console.log("PASS History pages closed work 20 at a time, newest first, with Show more");
}

{
  const root = make({ title:"Ship the task board", children:[0, 0] as number[] });
  const a = make({ parent:root.id, status:"in_progress", assignee:"board-ui", title:"Build the board" });
  const b = make({ parent:root.id, status:"done", assignee:"backend-lead", title:"Feed contract" });
  root.children = [a.id, b.id];
  const other = make({ title:"Unrelated fix" });
  const openList = [root, a, other];
  const html = render(<Columns open={openList} openTask={noop}/>);
  assert.deepEqual(cardIds(html).sort(), [root.id, other.id].sort(), "parent + unrelated = 2 cards; children aren't cards");
  const detail = body({ task:root, request:null, activity:[], result:null }, [...openList, b]);
  const linked = part(detail, "linked");
  assert.match(linked, /Linked work \(2\)/);
  assert.match(linked, /Build the board/);
  assert.match(linked, /In progress · board-ui/);
  assert.match(linked, /Feed contract/);
  assert.match(linked, /Done · backend-lead/);
  console.log("PASS A parent with 2 children plus an unrelated task is 2 cards; the children are in the parent's detail");

  const orphan = make({ parent:999, title:"Orphan step", status:"blocked" });
  const closedParent = make({ status:"done", children:[] });
  const child = make({ parent:closedParent.id, title:"Step of closed parent" });
  const h = render(<Columns open={[orphan, child]} openTask={noop}/>);
  assert.deepEqual(cardIds(h).sort(), [orphan.id, child.id].sort(), "open children of closed or invisible parents are their own cards");
  const nested = boardCards([make({ id:1, children:[2] }), make({ id:2, parent:1, children:[3] }), make({ id:3, parent:2 })]);
  assert.deepEqual(Object.values(nested).flat().map(t => t.id), [1], "only explicit parent links; grandchildren stay inside");
  console.log("PASS An open child whose parent is closed or invisible is still shown as its own card");
}

{
  const tail = "SECOND-PARAGRAPH-ONLY-IN-REQUEST";
  const request = ("i told you the queue looks wrong ".repeat(30) + "\n\n").repeat(2) + tail + " " + "x".repeat(900);
  assert.ok(request.length >= 2000);
  const legacy = make({ title:request, titleSource:"derived" });
  assert.ok(legacy.title.length <= 300, "decoded titles are bounded");
  const card = render(<TaskCard task={legacy} open={noop}/>);
  assert.match(card, /class="[^"]*line-clamp-1[^"]*"/, "derived titles clamp to one line");
  assert.match(card, / title="i told you/, "full title in the title attribute");
  assert.doesNotMatch(card, new RegExp(tail), "the request never shows on a card");
  // #595: an explicit title is never rewritten; on a card it's clamped to two lines.
  assert.match(render(<TaskCard task={make({ title:"Explicit outcome", titleSource:"explicit" })} open={noop}/>), /line-clamp-2/);
  assert.match(render(<TaskCard task={make({ title:"No source yet" })} open={noop}/>), /line-clamp-1/, "unknown source is treated as derived");
  const detail = body({ task:legacy, request:{ text:request, author:{ kind:"user", id:"aakash" }, at:"2026-12-13T10:00:00.000Z", source:"chat" }, activity:[], result:null });
  assert.match(part(detail, "order"), new RegExp(tail), "the full request is in the detail");
  console.log("PASS A 2,000-character multi-line legacy title is clamped; the full request appears only in the detail");
}

{
  const message = { state:"working", label:"Working", headline:"You don't need to do anything", text:"The redirect works again. The tests run now.",
    line:"The redirect works again.", progress:"2 of 3 parts done", by:{ id:"frontend-lead", name:"Frontend Lead" }, at:"2026-12-01T00:00:00.000Z" };
  const t = make({ title:"Fix login", status:"in_review", urgency:"urgent", assignee:null, message });
  const card = render(<TaskCard task={t} open={noop}/>);
  assert.match(card, /<button type="button" data-task-card="\d+" aria-label="Fix login, Working, Nobody"/);
  for (const words of [">The redirect works again.<", ">Urgent<", ">Nobody<", ">2 of 3 parts done<", ">#" + t.id + "<"]) assert.ok(card.includes(words), words);
  assert.doesNotMatch(card, />Normal<|aakash|<time|tag|In review|The tests run now/, "no requester, time, tags, raw status or second sentence on a card");
  assert.equal(cardLabel(make({ title:"A", status:"blocked", assignee:"ci" })), "A, Waiting for other work, ci");
  // Work an agent started by itself says so, on the card, in the history and in the task (task 668).
  const own = make({ title:"Own idea", tags:["self-started", "ui"] });
  assert.match(render(<TaskCard task={own} open={noop}/>), />Started by an agent</);
  assert.doesNotMatch(render(<TaskCard task={make({ tags:["ui"] })} open={noop}/>), /Started by an agent/);
  assert.match(part(body({ task:own, request:null, activity:[], result:null }), "details"), />Started by<.*>An agent, by itself</);
  // What needs the owner is said whole on the card: what to do, where and why.
  const needs = make({ title:"Somebody hears about outages", status:"blocked", needsOwner:true, message:{ ...message, state:"you", label:"Waiting for you",
    headline:"Orchestrator needs you", text:"Open the email from Amazon and click Confirm. Until then nobody hears about an outage.", line:"Open the email from Amazon and click Confirm." } });
  const group = between(render(<Columns open={[needs]} openTask={noop}/>), "task-needs-you");
  assert.match(group, />Orchestrator needs you<.*>Open the email from Amazon and click Confirm\. Until then nobody hears about an outage\.</);
  // A paused task is at rest, never blocked.
  const paused = render(<Columns open={[make({ status:"paused" })]} openTask={noop}/>);
  assert.match(between(paused, "task-col-waiting"), /This is on hold for now\./);
  assert.doesNotMatch(paused, /[Bb]locked|Paused/);
  console.log("PASS A card says the state, the first sentence, assignee, urgency and parts in words; what needs the owner is there in full");
}

{
  // A host from before the message: only what the status says, never an old note as the present reason.
  const raw = { id:1, title:"Install", status:"blocked", blocker:"Fix accepted from task 431.", assignee:"w" };
  const told = (over:object) => { const m = decodeTask({ ...raw, ...over })!.message; return [m.state, m.label, m.headline, m.text]; };
  const nothing = "You don't need to do anything";
  assert.deepEqual(told({}), ["waiting", "Waiting for other work", nothing, "This is on hold for now."]);
  assert.deepEqual(told({ status:"queued" }), ["waiting", "Waiting for other work", nothing, "This has not started yet."]);
  assert.deepEqual(told({ status:"in_review" }), ["working", "Working", nothing, "This is being worked on."]);
  assert.deepEqual(told({ status:"done" }), ["done", "Done", nothing, "This is finished."]);
  assert.deepEqual(told({ status:"cancelled" }), ["cancelled", "Cancelled", nothing, "This was cancelled."]);
  assert.deepEqual(told({ needsOwner:true }).slice(0, 3), ["you", "Waiting for you", "This needs you"]);
  assert.equal(told({ needsOwner:true, caps:all(false) })[1], "Waiting for the owner", "a member isn't told to act");
  assert.doesNotMatch(render(<Columns open={[decodeTask(raw)!]} openTask={noop}/>), /Fix accepted/);
  assert.equal(decodeTask({ ...raw, message:{ state:"new", label:"x", headline:"x", text:"x" } })!.message.state, "waiting", "a state this page doesn't know falls back");
  console.log("PASS An older host's task is readable, and an old note is never shown as the reason");
}

{
  const detail = decodeDetail({ version:1, task:fixture.normal, ...fixture.detail, activity:[...fixture.detail.activity,
    { id:9, at:"2026-12-13T09:10:00.000Z", kind:"message", actor:{ kind:"agent", id:"frontend-lead" }, text:"DISCUSSION-ONLY reply" }] })!;
  const html = body(detail, [], { ...all(false), canComment:true });
  const request = part(html, "order"), discussion = part(html, "discussion");
  assert.match(request, /<p data-request="true" class="[^"]*whitespace-pre-wrap[^"]*\[overflow-wrap:anywhere\]/);
  assert.match(request, /Login sends users to \/undefined after SSO\.\nFix the redirect\./);
  assert.match(request, />aakash<\/span> · /, "author and time");
  assert.doesNotMatch(request, /DISCUSSION-ONLY/);
  assert.match(discussion, /DISCUSSION-ONLY reply/);
  assert.doesNotMatch(discussion, /Login sends users/);
  const order = ['aria-labelledby="task-message"', "data-reply=", ...PARTS.filter(p => html.includes('data-part="' + p + '"')).map(p => 'data-part="' + p + '"')].map(x => html.indexOf(x));
  assert.ok(order.every((at, i) => at >= 0 && (i === 0 || at > order[i - 1]!)), "message, reply, then the parts in order");
  assert.deepEqual(detail.activity.slice(0, 4).map(a => describe(a)), ["created the task", "changed status from Queued to In progress",
    "delegated #13 to orchestrator", "vendor ping"]);
  // Everything but the message and the reply starts closed, under its own name.
  const closed = body(detail, [], all(true), { parts:undefined });
  assert.ok(closed.includes("data-message") && closed.includes("data-reply"));
  for (const name of ["Original order", "Discussion and activity (" + detail.activity.length + ")", "Details and changes"])
    assert.match(closed, new RegExp('<button[^>]*aria-expanded="false"[^>]*>' + name.replace(/[()]/g, "\\$&")));
  assert.doesNotMatch(closed, /DISCUSSION-ONLY|Login sends users|aria-expanded="true"|Cancel task|>Status</);
  console.log("PASS A ticket shows the message and the reply; order, discussion, links and changes are closed under clear names");
}

{
  const parentless = make();
  assert.deepEqual(links({ ...parentless, parent:999 }, []).parent, { id:999, title:"", status:"", assignee:null }, "missing links stay bare ids");
  assert.equal(decodeDetail({ task:{ title:"no id" } }), null);
  assert.equal(statusLabel("in_review"), "In review");
  assert.deepEqual(decodeBoard({ access:"forbidden", message:"No access" }), { access:"forbidden", message:"No access" });
  const empty = decodeBoard({ version:1, viewer:{}, workers:"bad", tasks:[null, { id:"x" }] });
  assert.deepEqual(empty, { access:"ready", canCreate:false, canEdit:false, workers:[], tasks:[] }, "malformed input never becomes tasks or permissions");
  // The bridge sends the board already decoded and the view decodes it again: nothing is lost.
  const fromHost = decodeBoard({ version:1, viewer:{ canCreate:true, canEdit:true, role:"owner", reason:"capacity_not_team" },
    workers:[{ id:"orchestrator", name:"Orchestrator" }], tasks:[{ id:5, title:"Five" }] });
  assert.deepEqual(decodeBoard(JSON.parse(JSON.stringify(fromHost))), fromHost, "decoding the bridge's board again keeps canCreate, canEdit, role and reason");
  assert.equal(decodeBoard({ access:"ready", canCreate:"yes", role:{ x:1 } }).access === "ready"
    && (decodeBoard({ access:"ready", canCreate:"yes", role:{ x:1 } }) as { canCreate:boolean }).canCreate, false, "still only an explicit true");
  // Every decoder the board applies to bridge output is idempotent: decode(decode(x)) equals decode(x).
  const rt = <T,>(v:T):T => JSON.parse(JSON.stringify(v));
  const everyCap = Object.fromEntries(capNames.map(c => [c, true]));
  const rawTask = { id:7, revision:3, title:"  Seven  ", assignee:"orchestrator", requester:{ kind:"user", id:"aakash", name:"Aakash" },
    status:"blocked", active:true, needsOwner:true, urgency:"high", tags:["a", "b"], parent:2, children:[8, 9], related:[4], source:"chat",
    createdAt:"2026-12-14T00:00:00.000Z", updatedAt:"2026-12-14T00:01:00.000Z", caps:everyCap, visibility:"team", titleSource:"explicit" };
  const onceTask = decodeTask(rawTask)!;
  assert.deepEqual(onceTask.caps, everyCap, "every cap true survives");
  assert.deepEqual(decodeTask(rt(onceTask)), onceTask, "decodeTask is idempotent (caps, titleSource, parent/children)");
  const rawDetail = { task:rawTask, request:{ text:"Do it", author:{ kind:"user", id:"aakash" }, at:"2026-12-14T00:00:00.000Z", source:"chat" },
    activity:[
      { id:1, at:"2026-12-14T00:02:00.000Z", actor:{ kind:"agent", id:"orchestrator" }, kind:"message", text:"hi", to:["frontend-lead", "board-ui"] },
      { id:2, at:"", actor:{ kind:"agent", id:"orchestrator" }, kind:"message", text:"one", to:["board-ui"], recipient:{ kind:"agent", id:"board-ui", name:"Board UI" } },
      { id:3, at:"", actor:{ kind:"system", id:"loxomi" }, kind:"status", from:"queued", to:"blocked" },
      { id:4, at:"", actor:{ kind:"user", id:"aakash" }, kind:"delegated", task:9, to:"frontend-lead" },
    ], result:{ text:"done", at:"", author:{ kind:"agent", id:"board-ui" } } };
  const onceDetail = decodeDetail(rawDetail)!;
  const twiceDetail = decodeDetail(rt(onceDetail))!;
  assert.deepEqual(twiceDetail, onceDetail, "decodeDetail and its activity decoder are idempotent");
  assert.deepEqual(twiceDetail.activity[0]!.addressees, ["frontend-lead", "board-ui"], "addressees survive the bridge round trip");
  assert.match(render(<ActivityEntry a={twiceDetail.activity[0]!} workers={fixture.workers}/>), /<strong>orchestrator<\/strong> → <strong>Frontend Lead, board-ui<\/strong>/,
    "a message to several workers still reads sender → recipients after the bridge");
  assert.equal(decodeDetail({ ...rawDetail, activity:[{ id:9, at:"", actor:{ kind:"agent", id:"x" }, kind:"message", addressees:["ok", "Not Valid!"] }] })!
    .activity[0]!.addressees, undefined, "a decoded list is validated the same way");
  assert.equal(decodeTask({ id:1, titleSource:"guess" })!.titleSource, undefined, "only known title sources are kept");
  assert.deepEqual(assigneeOptions(fixture.workers, "retired-bot").map(o => o.value), [NONE, "frontend-lead", "orchestrator", "ci-management", "retired-bot"]);
  console.log("PASS Decoder defaults permissions to read-only and drops malformed rows");
}

{
  const calls:Record<string, unknown>[] = [];
  const stub = (reply:unknown):Change => (async (params:Record<string, unknown>) => { calls.push(params); return reply; }) as Change;
  assert.deepEqual(await updateTask(stub({ task:{} }), 12, 3, { status:"in_review" }), { kind:"ok" });
  assert.deepEqual(calls.at(-1), { op:"task-update", id:12, revision:3, status:"in_review" }, "status change carries the seen revision");
  assert.deepEqual(await updateTask(stub({ conflict:true, message:"changed", task:null }), 12, 3, { assignee:"ci" }),
    { kind:"conflict", patch:{ assignee:"ci" } }, "a conflict keeps the attempted change for Apply again");
  assert.deepEqual(await updateTask(stub({ gone:true, message:"hidden" }), 12, 3, { status:"done" }), { kind:"gone", message:"hidden" });
  assert.deepEqual(await updateTask(stub(undefined), 12, 3, { status:"done" }), { kind:"failed" });

  const draft = editDraft(newDraft(), "Please retry");
  const failed = await sendReply(stub(undefined), 12, draft);
  assert.equal(failed, draft, "a failed reply keeps the text and its key");
  const retried = await sendReply(stub({ activity:{} }), 12, failed);
  assert.deepEqual(calls.slice(-2).map(c => c.requestKey), [draft.key, draft.key], "the retry reuses the same requestKey");
  assert.deepEqual(calls.at(-1), { op:"task-message", id:12, text:"Please retry", requestKey:draft.key });
  assert.equal(retried.text, "");
  assert.notEqual(retried.key, draft.key, "a sent reply gets a fresh key");
  assert.notEqual(editDraft(draft, "Please retry!").key, draft.key, "editing makes a new message");
  const conflictHtml = body({ task:make(), request:null, activity:[], result:null }, [], all(false), { conflict:{ status:"done" } });
  assert.match(conflictHtml, /your change to status wasn&#x27;t applied/);
  assert.match(conflictHtml, />Apply again</);
  console.log("PASS Status change, conflict and reply retry keep revisions and idempotency keys");
}

{
  const sent = decodeDetail({ task:fixture.normal, activity:[
    { id:7, at:"2026-12-13T09:10:00.000Z", kind:"message", actor:{ kind:"agent", id:"frontend-lead" },
      recipient:{ kind:"agent", id:"queue-runtime", name:"Queue Runtime" }, text:"Please add recipient." },
    { id:8, at:"2026-12-13T09:11:00.000Z", kind:"message", actor:{ kind:"agent", id:"orchestrator" }, text:"No recipient here." },
    { id:9, at:"2026-12-13T09:12:00.000Z", kind:"assigned", actor:{ kind:"user", id:"aakash" }, to:"frontend-lead", recipient:"bad" },
  ] })!.activity;
  const mail = render(<ol><ActivityEntry a={sent[0]!}/></ol>);
  assert.match(mail, /<strong>frontend-lead<\/strong> → <strong>Queue Runtime<\/strong> · <time dateTime="2026-12-13T09:10:00.000Z"/);
  assert.match(mail, /Please add recipient\./);
  const fallback = render(<ol><ActivityEntry a={sent[1]!}/></ol>);
  assert.match(fallback, /<strong>orchestrator<\/strong> sent a message/);
  assert.doesNotMatch(fallback, /→/);
  assert.equal(sent[2]!.recipient, undefined, "a recipient is never derived from `to` or a malformed value");
  assert.match(render(<ol><ActivityEntry a={sent[2]!}/></ol>), /assigned it to frontend-lead/);
  console.log("PASS Discussion shows actor → recipient · time and text; other entries keep their wording");
}

{
  const head = (depth:number) => render(<Sheet><DetailHeader depth={depth} title="Ship it" back={noop} close={noop}/></Sheet>);
  const first = head(1);
  assert.match(first, /<button[^>]*class="[^"]*min-\[769px\]:hidden[^"]*"[^>]*>(?:(?!<\/button>).)*Back to Queue/s, "Back to Queue on narrow screens");
  assert.match(first, /aria-label="Close task"[^>]*class="[^"]*max-\[768px\]:hidden|class="[^"]*max-\[768px\]:hidden[^"]*"[^>]*aria-label="Close task"/);
  assert.match(first, /<h2[^>]*class="[^"]*text-xl[^"]*">Ship it<\/h2>/, "the outcome title in large type");
  assert.match(head(2), />.*Back<\/button>/s, "Back returns to the previous task after following a link");
  const loading = render(<Tasks project="alpha"/>);
  assert.match(loading, /role="status"/);
  assert.match(loading, /Loading the queue/);
  assert.doesNotMatch(loading, /#\d+|Fix login/, "no example data before the host answers");
  const offline = render(<QueueState alert title="Factory host offline" retry={noop}>Host down.</QueueState>);
  assert.match(offline, /role="alert"/);
  assert.match(offline, /Try again/);
  console.log("PASS Detail header offers Back and close by width; queue states stay honest without sample data");
}

{
  const dir = join(import.meta.dir, "../app/tasks");
  for (const file of readdirSync(dir)) {
    const text = readFileSync(join(dir, file), "utf8");
    assert.doesNotMatch(text, /@mantine\//, file + " imports Mantine");
    assert.doesNotMatch(text, /from "\.\.\/ui"/, file + " imports the Mantine-based app/ui wrappers");
    assert.doesNotMatch(text, /className="queue[A-Z]/, file + " still uses tasks.css classes");
  }
  assert.ok(!readdirSync(dir).includes("tasks.css") && !readdirSync(dir).includes("workers.tsx"), "old stylesheet and worker sidebar are gone");
  const css = readFileSync(join(dir, "board.css"), "utf8");
  assert.doesNotMatch(css, /@import "tailwindcss";|@import "tailwindcss\/preflight/, "no Tailwind preflight");
  assert.doesNotMatch(css, /^\s*--secondary\s*:/m, "shadcn tokens never redefine the app's --secondary");
  console.log("PASS No Mantine left in app/tasks, and Tailwind loads without preflight or colliding tokens");
}

// --- #595 feed (task 1448), one block per producer fixture case ---------------------------
{
  // legacyTitle: a 2,014-character request whose derived title the host capped at 120 characters.
  const t = decodeTask(feed.legacyTitle.task)!;
  assert.equal(t.titleSource, "derived");
  const head = "Investigate why nightly exports time out for the largest workspaces and collect timings per stage";
  const request = (head + "\n\n" + "and collect timings per stage ".repeat(80)).slice(0, feed.legacyTitle.requestLength - 13) + " END-OF-BRIEF";
  assert.equal(request.length, feed.legacyTitle.requestLength);
  const card = render(<TaskCard task={t} open={noop}/>);
  assert.match(card, /<span title="Investigate why[^"]*" class="[^"]*line-clamp-1[^"]*">Investigate why/, "one clamped line");
  assert.doesNotMatch(card, /END-OF-BRIEF/, "the request never shows on a card");
  assert.ok(card.includes(t.title), "the title is shown as the host wrote it, never rewritten");
  const detail = decodeDetail({ task:feed.legacyTitle.task, request:{ text:request, author:{ kind:"user", id:"aakash", name:"Aakash" },
    at:"2026-12-13T09:00:01.000Z", source:"api" }, activity:[], result:null })!;
  const html = body(detail);
  const quoted = part(html, "order");
  assert.ok(quoted.includes("END-OF-BRIEF") && quoted.includes(head), "the full 2,014 characters are in the detail");
  const sheet = render(<Sheet><DetailHeader depth={1} title={t.title} back={noop} close={noop}/></Sheet>);
  assert.ok(sheet.includes(">" + t.title + "</h2>"), "the detail title is the whole title, unclamped");
  assert.doesNotMatch(sheet.match(/<h2[^>]*>/)![0], /line-clamp/);
  console.log("PASS #595 legacyTitle: the derived title is one clamped line on the card; the detail has it whole plus the 2,014-character request");
}

{
  // explicitTitle: renders as written, and the retitle is a plain attributed line.
  const detail = decodeDetail(feed.explicitTitle)!;
  assert.equal(detail.task.titleSource, "explicit");
  const card = render(<TaskCard task={detail.task} open={noop}/>);
  assert.match(card, /<span title="Board header fits at 360px" class="[^"]*line-clamp-2[^"]*">Board header fits at 360px<\/span>/,
    "written as given, two lines at most, full text in the title attribute");
  assert.doesNotMatch(card, /line-clamp-1/, "an explicit title isn't cut to one line");
  const retitled = detail.activity.find(a => a.kind === "retitled")!;
  assert.equal(describe(retitled), "renamed it from \u201cHeader fits on phones\u201d to \u201cBoard header fits at 360px\u201d");
  const discussion = part(body(detail), "discussion");
  assert.match(discussion, /<strong>Aakash<\/strong> renamed it from \u201cHeader fits on phones\u201d to \u201cBoard header fits at 360px\u201d/);
  assert.equal(describe({ ...retitled, from:undefined }), "renamed it to \u201cBoard header fits at 360px\u201d");
  assert.equal(describe({ ...retitled, kind:"archived_by_host" }), "archived by host", "unknown kinds stay neutral");
  console.log("PASS #595 explicitTitle: the title renders as written and the retitle is an attributed line");
}

{
  // blocked: the card and the ticket say the host's message, and the raw blocker nowhere.
  const t = decodeTask(feed.blocked)!;
  const html = render(<Columns open={[t]} openTask={noop}/>);
  assert.ok(html.includes(feed.blocked.message.text.replaceAll("'", "&#x27;")), feed.blocked.message.text);
  assert.ok(!html.includes(feed.blocked.blocker) || feed.blocked.message.text === feed.blocked.blocker);
  const ticket = body({ task:t, request:null, activity:[], result:null });
  for (const words of [t.message.label, t.message.headline, t.message.text]) assert.ok(ticket.includes(words.replaceAll("'", "&#x27;")), words);
  console.log("PASS #595 blocked: the card and the ticket say the host's message");
}

{
  // memberView: a teammate sees the owner's parent job as well (task 874); related comes from the field.
  const detail = decodeDetail(feed.memberView.detail)!;
  const known = decodeBoard(feed.memberView.list);
  assert.ok(known.access === "ready");
  if (known.access !== "ready") throw new Error("board");
  assert.equal(detail.task.parent, 1);
  const html = body(detail, known.tasks);
  const linked = part(html, "linked");
  assert.match(linked, /Part of[\s\S]*#1[\s\S]*Owner-only planning/);
  assert.match(linked, /Related[\s\S]*#3[\s\S]*Kabir: fix the invoice date format/);
  const line = detail.activity.find(a => a.kind === "linked")!;
  assert.equal(describe(line), "updated links: part of #1; related to #3");
  assert.equal(describe({ ...line, parent:1, related:[] }), "updated links: part of #1");
  assert.equal(describe({ ...line, parent:null, related:[] }), "updated links");
  assert.equal(describe({ id:1, at:"", actor:{ kind:"agent", id:"w" }, kind:"linked", task:12 }), "linked #12", "the older shape keeps its line");
  const owner = decodeTask(feed.memberView.ownerSees)!;
  assert.match(part(body({ ...detail, task:owner }, [owner]), "linked"), /Part of[\s\S]*#1/, "the owner sees the parent");
  console.log("PASS #595 memberView: the parent and the related job are shown, and the linked line names them");
}

{
  // history.closedFirstPage: 50, then the rest; a repeated id appears once; open ids stay out.
  const first = decodeBoard(feed.history.closedFirstPage);
  if (first.access !== "ready") throw new Error("page");
  const rest = [11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1].map(id => decodeTask({ ...feed.history.closedFirstPage.tasks.at(-1), id, title:"Closed task " + id })!);
  const page1 = render(<PagedHistory tasks={first.tasks} end={false} loading={false} error="" older={noop} openTask={noop}/>);
  assert.equal(cardIds(page1).length, 50);
  assert.match(page1, /Showing the latest 50 closed tasks\./);
  assert.match(page1, />Show older<\/button>/);
  const both = render(<PagedHistory tasks={[...first.tasks, ...rest]} end={true} loading={false} error="" older={noop} openTask={noop}/>);
  assert.equal(cardIds(both).length, 60);
  assert.equal(new Set(cardIds(both)).size, 60, "no duplicates");
  assert.match(both, /Showing all 60 closed tasks\./);
  assert.doesNotMatch(both, /Show older/);
  const reopened = decodeTask({ ...feed.history.closedFirstPage.tasks[0], status:"queued" })!;
  assert.equal(cardIds(render(<PagedHistory tasks={first.tasks} open={[reopened]} end={true} loading={false} error="" older={noop} openTask={noop}/>))
    .includes(reopened.id), false, "a task back in the open list isn't history");
  const loading = render(<PagedHistory tasks={first.tasks} end={false} loading={true} error="" older={noop} openTask={noop}/>);
  assert.match(loading, /aria-busy="true"/);
  assert.match(loading, /<button[^>]*disabled=""[^>]*>Loading older…<\/button>/);
  const failed = render(<PagedHistory tasks={first.tasks} end={false} loading={false} error="Host unavailable." older={noop} openTask={noop}/>);
  assert.match(failed, /Couldn&#x27;t load older tasks\. Host unavailable\./);
  assert.match(failed, />Try again<\/button>/);
  console.log("PASS #595 history: 50 closed, then the rest behind Show older, joined by id, with loading and failure in words");
}

{
  // Rename's two resting states, server-rendered: the button, and the field with an error.
  const t = decodeDetail(feed.explicitTitle)!.task;
  const button = render(<RenameTitle task={t} save={async () => ({ kind:"unchanged" })}/>);
  assert.match(button, /<button[^>]*data-rename-open="true"[^>]*>.*Rename<\/button>/s);
  const field = render(<RenameTitle task={t} save={async () => ({ kind:"unchanged" })} initial={{ text:"Fix", revision:2 }}
    initialError="Use at least 5 characters."/>);
  assert.match(field, /<form data-rename="true"/);
  assert.match(field, /<label[^>]*for="([^"]+)"[^>]*>Title<\/label>/);
  const id = field.match(/<label[^>]*for="([^"]+)"/)![1]!;
  assert.match(field, new RegExp('<input[^>]*id="' + id.replace(/[:]/g, "\\:") + '"[^>]*aria-invalid="true"'), "the label names the field and it's marked invalid");
  assert.match(field, /role="alert"[^>]*>Use at least 5 characters\.<\/p>/);
  assert.match(field, /5–120 characters · 3 used/);
  assert.match(field, /<button[^>]*type="submit"[^>]*>Save title<\/button>/);
  assert.match(field, />Cancel<\/button>/);
  const ticket = body({ task:t, request:null, activity:[], result:null }, [], all(true), { rename:<span data-slot-rename/> });
  assert.match(part(ticket, "details"), /<span data-slot-rename="true"><\/span>/, "Rename sits with the other changes");
  console.log("PASS #595 Rename renders as a labelled field with its error and length hint, under Details and changes");
}


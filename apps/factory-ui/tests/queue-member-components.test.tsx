import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { UIProvider } from "../app/ui";
import { MemberHome } from "../app/member";
import { ActivityEntry, DetailBody, TaskControls } from "../app/tasks/detail";
import { TaskCard } from "../app/tasks/board";
import { newDraft } from "../app/tasks/actions";
import { assigneeOptions } from "../app/tasks/create";
import { allows, capNames, decodeBoard, decodeDetail, decodeTask, effectiveCaps, failureText, reasonText, type Caps, type TaskSummary } from "../lib/tasks";
// Producer fixture, pinned from queue-runtime 5cdceb4 (packages/core/test/fixtures/task-queue.json).
import live from "./fixtures/task-queue.json";

const render = (children:React.ReactNode) =>
  renderToStaticMarkup(<UIProvider>{children}</UIProvider>).replace(/<style[^>]*>[\s\S]*?<\/style>/g, "");
const workers = [{ id:"frontend-lead", name:"Frontend Lead" }, { id:"backend-lead", name:"Backend Lead" }];
const base = { id:21, revision:2, title:"Kabir's report", assignee:"frontend-lead", requester:{ kind:"user", id:"user:kabir" },
  status:"blocked", urgency:"normal", tags:[], visibility:"private" };
const board = (caps:unknown, viewer:Record<string, unknown> = { canCreate:true }) => {
  const b = decodeBoard({ version:1, viewer, workers, tasks:[{ ...base, ...(caps === undefined ? {} : { caps }) }] });
  assert.equal(b.access, "ready");
  return b as Extract<typeof b, { access:"ready" }>;
};
const all = (value:boolean) => Object.fromEntries(capNames.map(n => [n, value])) as Caps;
function controls(caps:unknown, status = "blocked") {
  const b = board(caps);
  const task = { ...b.tasks[0]!, status } as TaskSummary;
  return render(<TaskControls task={task} caps={effectiveCaps(task, b)} workers={workers} pending={false} update={() => {}}/>);
}
const has = (html:string, labels:string[], present = true) => labels.forEach(l =>
  (present ? assert.match : assert.doesNotMatch)(html, new RegExp("(?:>|</svg> )" + l + "<|label[^>]*>" + l), (present ? "missing " : "unexpected ") + l));

{
  const user = controls({ canComment:true, canCancel:true, canRetry:true, canEdit:true, canShare:false, canReassign:false, canResolve:false, futureCap:true });
  has(user, ["Urgency", "Retry task", "Cancel task"]);
  has(user, ["Status", "Assignee", "Let others reply", "Flag for owner"], false);
  has(controls({ canRetry:true }, "in_progress"), ["Retry task"], false);
  const admin = controls({ canComment:true, canCancel:true, canEdit:true, canShare:true });
  has(admin, ["Let others reply", "Cancel task", "Urgency"]);
  has(admin, ["Retry task", "Status", "Assignee"], false);
  const owner = controls(all(true), "in_progress");
  has(owner, ["Status", "Assignee", "Urgency", "Flag for owner", "Let others reply", "Cancel task"]);
  has(owner, ["Tags"], false);
  assert.equal(controls({}), "", "no caps, no controls");
  assert.equal(controls(undefined), "", "a member response without caps is all-denied");
  console.log("PASS User, admin and owner caps drive exactly the controls the host allows");
}

{
  const b = board({ canEdit:true, canHack:true, canShare:"yes" });
  assert.deepEqual(b.tasks[0]!.caps, { ...all(false), canEdit:true }, "unknown or non-true caps are false");
  const owner11 = decodeBoard({ version:1, viewer:{ canCreate:true, canEdit:true }, workers, tasks:[base] });
  assert.ok(owner11.access === "ready");
  assert.deepEqual(effectiveCaps(owner11.tasks[0]!, owner11), { ...all(true), canShare:false }, "v1.1 owner keeps today's controls; no visibility field there");
  const c = { ...all(false), canEdit:true, canRetry:true, canCancel:true };
  assert.deepEqual(["urgency", "tags", "assignee", "needsOwner", "visibility", "note"].map(f => allows(c, f, "x", "blocked")),
    [true, true, false, false, false, false]);
  assert.deepEqual([allows(c, "status", "queued", "blocked"), allows(c, "status", "queued", "done"),
    allows(c, "status", "cancelled", "queued"), allows(c, "status", "done", "blocked")], [true, false, true, false]);
  assert.equal(allows({ ...all(false), canResolve:true }, "status", "queued", "done"), true, "reopening a done task is canResolve");
  assert.equal(allows({ ...all(false), canShare:true }, "visibility", "everyone", "queued"), false);
  console.log("PASS Cap mapping follows the member contract and denies anything unlisted");
}

{
  assert.match(failureText(409, "capacity_not_team", "raw"), /isn't on team capacity/);
  assert.match(failureText(503, undefined, "raw"), /draft is kept/);
  assert.equal(failureText(400, "invalid", "Host said no."), "Host said no.");
  assert.deepEqual(assigneeOptions(workers, null, true).map(o => o.value), ["frontend-lead", "backend-lead"], "members must pick a listed worker");
  assert.equal(assigneeOptions(workers)[0]!.label, "Unassigned");
  const reason = board(undefined, { canCreate:false, reason:"capacity_not_team" });
  assert.deepEqual([reason.canCreate, reason.reason], [false, "capacity_not_team"]);
  assert.match(reasonText(reason.reason), /isn't on team capacity/, "the host's reason code is shown in words, never raw");
  assert.doesNotMatch(reasonText("something_new"), /something_new/);
  assert.match(failureText(503, "provider_unavailable", "raw"), /No model provider is available/);
  console.log("PASS Member failures and create rules read in plain words");
}

{
  const activity = decodeDetail({ task:base, activity:[
    { id:1, kind:"message", actor:{ kind:"agent", id:"orchestrator" }, to:["frontend-lead", "backend-lead"], text:"Both of you" },
    { id:2, kind:"message", actor:{ kind:"agent", id:"orchestrator" }, to:["frontend-lead"], recipient:{ kind:"agent", id:"frontend-lead" } },
    { id:3, kind:"message", actor:{ kind:"agent", id:"orchestrator" }, to:["ok", "../bad"], text:"Malformed" },
    { id:4, kind:"status", actor:{ kind:"user", id:"aakash" }, from:"queued", to:"blocked" },
  ] })!.activity;
  const html = activity.map(a => render(<ol><ActivityEntry a={a} workers={workers}/></ol>));
  assert.match(html[0]!, /<strong>orchestrator<\/strong> → <strong>Frontend Lead, Backend Lead<\/strong>/);
  assert.match(html[1]!, /→ <strong>Frontend Lead<\/strong>/, "recipient preferred, display name used");
  assert.equal(activity[2]!.addressees, undefined);
  assert.doesNotMatch(html[2]!, /→/);
  assert.match(html[2]!, /sent a message/);
  assert.doesNotMatch(html[3]!, /→/);
  assert.match(html[3]!, /changed status from Queued to Blocked/);
  console.log("PASS Message addressees render as sender → names; malformed lists and status targets are never recipients");
}

{
  const bare = decodeDetail({ task:base, activity:[{ id:1, kind:"note", actor:{ kind:"user", id:"user:mira" } }] })!;
  assert.deepEqual([bare.request, bare.result, bare.activity[0]!.text], [null, null, undefined], "omitted text stays omitted");
  const row = render(<TaskCard task={board(undefined).tasks[0]!} open={() => {}}/>);
  assert.match(row, /Kabir&#x27;s report/);
  assert.doesNotMatch(row, /Original|request text/i);
  console.log("PASS Task text the host omits is never rendered or filled in");
}

{
  const home = render(<MemberHome project="alpha" workspace="Alpha"/>);
  assert.match(home, /role="radiogroup"[^>]*aria-label="Member view"|aria-label="Member view"[^>]*role="radiogroup"/);
  const radio = (label:string) => home.match(new RegExp('<[^>]*role="radio"[^>]*><svg (?:(?!</svg>).)*</svg>' + label + '<'))?.[0] ?? "";
  assert.match(radio("Settings"), /role="radio"/);
  assert.match(radio("Settings"), /aria-checked="true"/, "Settings selected by default");
  assert.match(radio("Queue"), /aria-checked="false"/);
  assert.match(home, />Settings</);
  assert.match(radio("Queue"), /role="radio"/);
  assert.match(home, />Queue</);
  console.log("PASS MemberHome offers a labelled, keyboard-native Settings | Queue switch");
}

{
  const owner = decodeTask(live.normal)!, member = decodeTask(live.hard)!;
  assert.deepEqual(owner.caps, all(true), "owner tasks carry every cap");
  assert.equal(owner.visibility, "private");
  const ownerControls = render(<TaskControls task={owner} caps={effectiveCaps(owner, { canEdit:false })} workers={workers}
    pending={false} update={() => {}}/>);
  has(ownerControls, ["Status", "Assignee", "Urgency", "Let others reply", "Cancel task"]);
  assert.deepEqual(member.caps, { ...all(false), canComment:true });
  assert.equal(render(<TaskControls task={member} caps={effectiveCaps(member, { canEdit:true })} workers={workers}
    pending={false} update={() => {}}/>), "", "comment-only caps show no edit controls, even beside an owner-ish viewer");
  const [msg] = decodeDetail({ task:live.normal, activity:[live.memberMessage] })!.activity;
  assert.deepEqual([msg!.recipient?.id, msg!.addressees], ["backend-lead", ["backend-lead"]]);
  assert.match(render(<ol><ActivityEntry a={msg!} workers={workers}/></ol>), /<strong>frontend-lead<\/strong> → <strong>Backend Lead<\/strong>/);
  console.log("PASS Producer fixture (queue-runtime 5cdceb4) decodes caps, visibility and member messages as the view expects");
}

{
  // Member scope end to end in the detail: comment-only caps give a reply box and nothing else,
  // a member never gets the owner-only follow-up, and an owner-ish viewer can't widen host caps.
  const member = decodeTask(live.hard)!;
  const caps = effectiveCaps(member, { canEdit:true });
  const html = render(<DetailBody detail={{ task:member, request:null, activity:[], result:null }} known={[]} workers={workers}
    caps={caps} pending={false} notice={null} conflict={null} draft={newDraft()} open={() => {}} update={() => {}}
    reapply={() => {}} dismiss={() => {}} setDraft={() => {}} reply={() => {}} parts={["details"]}/>);
  assert.match(html, /<textarea[^>]*data-reply/);
  assert.match(html, />Reply to Backend Lead<\/button>|>Reply to [^<]+<\/button>|>Send reply<\/button>/);
  assert.match(html, />Waiting for the owner<|>Waiting for other work<|>Working</, "a member isn't told that it waits for them");
  assert.doesNotMatch(html, /Waiting for you/);
  assert.doesNotMatch(html, /<label[^>]*>(Status|Assignee|Urgency)/);
  has(html, ["Retry task", "Cancel task", "Flag for owner", "Let others reply", "Add follow-up task"], false);
  console.log("PASS Member detail is caps-driven: reply only, no owner operations");
}

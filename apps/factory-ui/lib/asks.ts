// Questions agents have open for whoever reads this: the owner, or a teammate about their own jobs (tasks 394 and 874). Pure decoding shared by the bridge and the views.
// Contract, from the task queue API (docs/factory-task-queue.md, Asks to the owner):
//   GET /factories/:f/tasks/asks -> {version:1, asks:[OwnerAsk]}, open ones only, oldest first, only what was put to the reader.
//   POST /factories/:f/tasks/:id/asks/:ask/answer {answer} | {text} -> {ask, task}. 409 ask_closed: too late.
// Their own task views also carry ownerAsk, the open one. askedOf: on the owner's view, the teammate a question was put to.
// kind "step" is something only the owner can allow, with the host's own two buttons. kind "question" has the
// agent's own answers, and none of them approves anything. again: why the host puts it to the owner once more.
// A job's tool call that waits for the owner's approval comes the same way, with approval:{tool}. Its card is
// the task's own. The chats already show it as an approval, so the asks list leaves it out.
// Malformed asks are dropped: a question that can't be shown whole can't be answered. What the bridge
// already decoded (by and answer as plain text) decodes the same again.

export type Ask = {
  id:string; task:number; kind:"step" | "question"; action:string; changes?:string; canUndo?:boolean; answers:string[]; again?:string;
  by:string; worker:string; startedBy?:string; at:string; state:"open" | "answered" | "withdrawn" | "closed";
  answer?:string;
  /** A tool call that waits for approval (task 618), not a question: action is the exact call, and only Approve or Deny answers it. */
  approval?:{ tool:string };
};
export type AskList = { status:"ok"; asks:Ask[] } | { status:"unsupported"; message:string };

export const unsupportedAsks = "This host version can't ask you questions here yet.";
export const ASK_ID = /^[0-9A-Z]{26}$/;
/** A step's buttons. The host alone supplies them, in this order. */
export const APPROVE = "Approve", DENY = "Deny";
const states = ["open", "answered", "withdrawn", "closed"] as const;

type Raw = Record<string, unknown>;
const obj = (v:unknown):Raw => (v && typeof v === "object" && !Array.isArray(v) ? v as Raw : {});
const nested = (v:unknown, key:string) => (typeof v === "string" ? v : obj(v)[key]);
// eslint-disable-next-line no-control-regex
const plain = (v:unknown, limit:number) => (typeof v === "string" ? v.slice(0, limit).replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").trim() : "");

export function decodeAsk(value:unknown):Ask | null {
  const r = obj(value);
  const task = r.task, state = states.find(s => s === r.state);
  const kind = r.kind === "step" || r.kind === "question" ? r.kind : null, step = kind === "step";
  const tool = plain(obj(r.approval).tool, 80);
  const action = plain(r.action, tool ? 4000 : 2000), changes = plain(r.changes, 2000), worker = plain(r.worker, 80), again = plain(r.again, 1000);
  const answers = Array.isArray(r.answers) ? r.answers.map(a => plain(a, 40)) : [];
  if (typeof r.id !== "string" || !ASK_ID.test(r.id) || typeof task !== "number" || !Number.isSafeInteger(task) || task < 1 ||
    !state || !kind || !action || !worker || answers.length < 2 || answers.length > 4 || answers.some(a => !a) ||
    (step && (!changes || typeof r.canUndo !== "boolean" || answers.length !== 2 || answers[0] !== APPROVE || answers[1] !== DENY))) return null;
  const startedBy = plain(r.startedBy, 160), answer = plain(nested(r.answer, "answer"), 20000);
  return { id:r.id, task, kind, action, ...(step ? { changes, canUndo:r.canUndo as boolean } : {}), answers, ...(again ? { again } : {}), by:plain(nested(r.by, "id"), 80) || worker, worker,
    ...(startedBy ? { startedBy } : {}), at:plain(r.at, 40), state, ...(answer ? { answer } : {}), ...(tool && step ? { approval:{ tool } } : {}) };
}
export function decodeAsks(value:unknown):AskList {
  const r = obj(value);
  if (r.version !== 1 || !Array.isArray(r.asks)) return { status:"unsupported", message:unsupportedAsks };
  return { status:"ok", asks:r.asks.map(decodeAsk).filter((a):a is Ask => !!a) };
}
/** The asks one chat shows: a worker's own, and every one in the coordinator's. */
export const asksFor = (list:AskList | undefined, agent:string, coordinator:boolean) =>
  list?.status === "ok" ? list.asks.filter(a => coordinator || a.worker === agent) : [];

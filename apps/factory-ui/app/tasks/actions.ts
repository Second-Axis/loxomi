// Task changes as plain functions over the shared change() from use-queue.ts, so the
// conflict, gone and retry-key rules are testable without a browser.
import {
  cleanTitle, decodeTask, renameError, renameUnavailable, renameUnsupported, titleProblem, type Conflict, type Gone, type TaskSummary,
} from "../../lib/tasks";
import type { Ask } from "../../lib/asks";
import { newKey, type Change } from "./use-queue";

export type Patch = Record<string, unknown>;
export type Outcome = { kind:"ok" } | { kind:"conflict"; patch:Patch } | { kind:"gone"; message:string } | { kind:"failed" };

// One PATCH against the revision the person saw. A conflict keeps the attempted patch
// so it can be applied again to the latest version; nothing is retried silently.
export async function updateTask(change:Change, id:number, revision:number, patch:Patch):Promise<Outcome> {
  const r = await change<Partial<Conflict & Gone>>({ op:"task-update", id, revision, ...patch });
  if (!r) return { kind:"failed" };
  if (r.gone) return { kind:"gone", message:r.message ?? "" };
  if (r.conflict) return { kind:"conflict", patch };
  return { kind:"ok" };
}

// Owner adopts a held task (#801) at the revision they saw. One call, never retried here:
// a 409 means someone or something already handled it, and the reply carries the current task.
export type Call = (params:Record<string, unknown>) => Promise<unknown>;
export type AdoptOutcome = { kind:"adopted" | "handled"; task:TaskSummary | null } | { kind:"gone"; message:string }
  | { kind:"failed"; message:string };
export async function adoptTask(call:Call, id:number, revision:number):Promise<AdoptOutcome> {
  let r:Partial<Conflict & Gone> & Record<string, unknown>;
  try { r = (await call({ op:"task-update", id, revision, adopt:true }) ?? {}) as typeof r; }
  catch (e) { return { kind:"failed", message:(e as Error).message || "Couldn't adopt this task." }; }
  if (r.gone) return { kind:"gone", message:r.message ?? "" };
  if (r.conflict) return { kind:"handled", task:r.task ?? null };
  return { kind:"adopted", task:decodeTask(r) };
}

// Rename (#595): PATCH {revision, title} at the revision the person opened the editor on.
// Every failure comes back as words for the field; nothing is retried here. A conflict
// carries the re-read task, so the editor can keep the typed text against the latest revision.
// unsupported: the connection refused the field (an older hosted connector). There's no
// capability signal to ask first, so the first refusal turns Rename off for this page
// session, on this transport, and nothing more is sent.
export type RenameOutcome = { kind:"saved"; task:TaskSummary | null } | { kind:"unchanged" }
  | { kind:"conflict"; task:TaskSummary | null; message:string } | { kind:"gone"; message:string }
  | { kind:"invalid" | "failed" | "unsupported"; message:string };
let renameOff = false;
export const renameAvailable = () => !renameOff;
/** Tests only: a new page session. */
export const resetRenameAvailability = () => { renameOff = false; };
export async function renameTask(call:Call, id:number, revision:number, title:string, current:string):Promise<RenameOutcome> {
  if (renameOff) return { kind:"unsupported", message:renameUnavailable };
  const problem = titleProblem(title);
  if (problem) return { kind:"invalid", message:problem };
  // The host records nothing for the same title, so there is nothing to send.
  if (cleanTitle(title) === current) return { kind:"unchanged" };
  let r:Partial<Conflict & Gone> & Record<string, unknown>;
  try { r = (await call({ op:"task-update", id, revision, title:cleanTitle(title) }) ?? {}) as typeof r; }
  catch (e) {
    const err = e as Error & { status?:number; code?:string };
    if (renameUnsupported(err.status, err.code)) { renameOff = true; return { kind:"unsupported", message:renameUnavailable }; }
    return { kind:"failed", message:renameError(err.status, err.code, err.message) };
  }
  if (r.gone) return { kind:"gone", message:r.message ?? "" };
  if (r.conflict) return { kind:"conflict", task:r.task ?? null, message:renameError(409, "conflict", "") };
  return { kind:"saved", task:decodeTask(r) };
}

// A reply draft keeps its idempotency key until it is sent, so retrying after a failure
// can't post twice. Editing the text makes it a new message with a new key.
export type Draft = { text:string; key:string };
export const newDraft = ():Draft => ({ text:"", key:newKey() });
export const editDraft = (_:Draft, text:string):Draft => ({ text, key:newKey() });
// With a question open on the task, the owner's reply answers exactly that one (task 394).
export async function sendReply(change:Change, id:number, draft:Draft, ask?:Ask):Promise<Draft> {
  // Only Approve or Deny answers a tool call that waits. Words are an ordinary reply to its worker.
  const done = await change(ask && !ask.approval ? { op:"task-answer", id, ask:ask.id, text:draft.text }
    : { op:"task-message", id, text:draft.text, requestKey:draft.key });
  return done ? newDraft() : draft;
}

export const fieldNames:Record<string, string> = { status:"status", assignee:"assignee", urgency:"urgency",
  needsOwner:"owner flag", visibility:"who can reply", title:"title" };

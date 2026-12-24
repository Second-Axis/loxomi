// The board shows work. Agents' messages to each other stay out of it.
import assert from "node:assert/strict";
import { boardCards, closedHistory, stalled, waitsForPerson, type State, type TaskSummary } from "../lib/tasks";

// The host says each task's state; here it follows the status unless a check says otherwise.
const task = (id:number, o:Partial<TaskSummary> & { state?:State } = {}) => {
  const { state = o.needsOwner ? "you" : ["in_progress", "in_review"].includes(o.status ?? "in_progress") ? "working" : "waiting", ...rest } = o;
  return { id, title:"Task " + id, status:"in_progress", active:false, needsOwner:false, urgency:"normal", tags:[], parent:null, children:[],
    updatedAt:"2026-12-22T00:00:0" + id + "Z", message:{ state, label:{ you:"Waiting for you", working:"Working", waiting:"Waiting for other work", done:"Done" }[state as string] }, ...rest } as unknown as TaskSummary;
};
const ids = (by:Record<string, TaskSummary[]>) => Object.values(by).flat().map(t => t.id).sort();

const chat = { tags:["conversation"] };
assert.deepEqual(ids(boardCards([task(1), task(2, chat), task(3, { ...chat, needsOwner:true })])), [1, 3]);
assert.deepEqual(closedHistory([[task(4, { status:"done" }), task(5, { ...chat, status:"done" })]] as TaskSummary[][]).map(t => t.id), [4]);
console.log("board work: messages between agents stay off the board");

// What needs the owner always has its own card (task 391): the owner looked at the Queue while a
// blocked sub-task waited for them and saw nothing.
const at = (by:Record<string, TaskSummary[]>) => Object.fromEntries(Object.entries(by).map(([k, v]) => [k, v.map(t => t.id)]));
const parent = task(1, { children:[2] });
const under = (o:Partial<TaskSummary>) => [parent, task(2, { parent:1, ...o })];

assert.deepEqual(at(boardCards(under({ needsOwner:true }))), { needs:[2], working:[1], waiting:[] }, "a waiting sub-task");
assert.deepEqual(at(boardCards(under({ status:"blocked" }))), { needs:[], working:[1], waiting:[2] }, "a blocked sub-task");
assert.deepEqual(at(boardCards(under({ status:"blocked", needsOwner:true }))), { needs:[2], working:[1], waiting:[] }, "both: one card");
for (const status of ["queued", "in_progress", "in_review", "paused"])
  assert.deepEqual(at(boardCards(under({ status }))), { needs:[], working:[1], waiting:[] }, status + " sub-task stays in its parent");
assert.deepEqual(at(boardCards([task(1), task(2, { needsOwner:true })])), { needs:[2], working:[1], waiting:[] }, "waiting, no parent");
assert.deepEqual(at(boardCards([task(1, { needsOwner:true }), task(2, { status:"blocked", urgency:"urgent" })])).needs, [1], "stopped work that an agent decides about is not the owner's");
assert.deepEqual(at(boardCards([task(1, { status:"blocked", state:"you" })])).needs, [1], "a stopped job only the owner can move is, without a flag too");
assert.deepEqual(at(boardCards([task(1, { needsOwner:true, status:"blocked", state:"waiting" })])).needs, [], "nor one whose question the owner has answered");
assert.deepEqual(boardCards([task(1, { needsOwner:true, status:"done" })]).needs, [], "closed work never needs the owner");
console.log("board work: a waiting or blocked sub-task has its own card; other sub-tasks stay in their parent");

// The host words each task for its reader (task 874): what waits for somebody else isn't in "Needs you".
const waits = (label:string) => ({ message:{ state:"waiting", label } }) as Partial<TaskSummary>;
const owners = waits("Waiting for the owner"), kabirs = waits("Waiting for Kabir"), others = waits("Waiting for other work");
assert.deepEqual(at(boardCards(under({ needsOwner:true, status:"blocked", ...owners }))), { needs:[], working:[1], waiting:[2] });
assert.deepEqual(at(boardCards([task(1, { needsOwner:true, ...owners }), task(2)])), { needs:[], working:[2], waiting:[1] }, "for a teammate it waits");
assert.deepEqual(at(boardCards(under({ state:"you" }))).needs, [2], "a teammate's own question has its card without the owner's flag");
assert.deepEqual([owners, kabirs, others, { message:{ state:"you", label:"Waiting for you" } } as Partial<TaskSummary>].map(t => waitsForPerson(t.message!)),
  ["Waiting for the owner", "Waiting for Kabir", "", ""], "only a person who isn't the reader is named");
const asked = (parentBy?:string, partBy?:string, tags:string[] = []) => at(boardCards([{ ...parent, askedBy:parentBy } as TaskSummary, task(2, { parent:1, askedBy:partBy, tags } as Partial<TaskSummary>)])).working;
assert.deepEqual([asked("the owner"), asked(undefined, "Kabir"), asked("Riya", "Kabir")], [[2, 1], [2, 1], [2, 1]], "a job of another person than its parent's has its own card");
assert.deepEqual([asked(), asked("Kabir", "Kabir"), asked("Kabir", undefined, ["self-started"])], [[1], [1], [1]], "one person's parts stay in their parent, and so does what an agent added by itself");
console.log("board work: Needs you holds what waits for the reader, and nobody else's");

assert.equal(stalled(parent, under({ status:"blocked" })), "1 part is stopped");
assert.equal(stalled(parent, under({ status:"blocked", needsOwner:true })), "1 part needs you", "counted once");
assert.equal(stalled(parent, under({ needsOwner:true })), "1 part needs you");
assert.equal(stalled(parent, under({ needsOwner:true, ...owners })), "1 part waits for the owner");
assert.equal(stalled(parent, [...under({ status:"blocked", ...kabirs }), task(3, { parent:1, needsOwner:true, ...owners }), task(4, { parent:1, ...kabirs }), task(5, { parent:1, status:"blocked", ...others })]),
  "2 parts wait for Kabir, 1 part waits for the owner, 1 part is stopped", "each part counted once, under who it waits for");
assert.equal(stalled(parent, under({ status:"paused" })), "1 part is stopped", "paused work is hidden in its parent");
assert.equal(stalled(parent, under({ status:"in_progress" })), "", "a healthy sub-task says nothing");
assert.equal(stalled(parent, under({ status:"cancelled", needsOwner:true })), "");
assert.equal(stalled(task(9), under({ status:"blocked" })), "", "another task's sub-task");
assert.equal(stalled(parent, [...under({}), task(3, { parent:2, status:"blocked" }), task(4, { parent:2, needsOwner:true }), task(5, { parent:3, needsOwner:true })]),
  "2 parts need you, 1 part is stopped", "at any depth: a hidden sub-task's own sub-tasks count too");
assert.equal(stalled(task(1, { parent:2 }), [task(1, { parent:2 }), task(2, { parent:1, status:"blocked" })]), "1 part is stopped", "a loop ends");
console.log("board work: a parent's card counts its blocked and waiting sub-tasks");

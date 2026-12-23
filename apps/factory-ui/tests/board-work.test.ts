// The board shows work. Agents' messages to each other stay out of it.
import assert from "node:assert/strict";
import { boardCards, closedHistory, type TaskSummary } from "../lib/tasks";

const task = (id:number, o:Partial<TaskSummary> = {}) => ({ id, title:"Task " + id, status:"in_progress", active:false, needsOwner:false,
  urgency:"normal", tags:[], parent:null, children:[], updatedAt:"2026-12-22T00:00:0" + id + "Z", ...o }) as unknown as TaskSummary;
const ids = (by:Record<string, TaskSummary[]>) => Object.values(by).flat().map(t => t.id).sort();

const chat = { tags:["conversation"] };
assert.deepEqual(ids(boardCards([task(1), task(2, chat), task(3, { ...chat, needsOwner:true })])), [1, 3]);
assert.deepEqual(closedHistory([[task(4, { status:"done" }), task(5, { ...chat, status:"done" })]] as TaskSummary[][]).map(t => t.id), [4]);
console.log("board work: messages between agents stay off the board");

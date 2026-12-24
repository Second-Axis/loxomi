// The message board for the bridge: one read-only op, the feed or one thread. Owner calls come from dispatch(). A
// member call passes the member's own bearer and Factories, and never falls back to the owner.
import { Failure } from "./projects";
import { decodeFeed, decodeThread, sorts, type FeedReply, type ThreadReply } from "./message-board";
import type { Api, MemberScope } from "./tasks-bridge";

export const messageBoardOps: Record<string, string[]> = { "message-board": ["factory", "sort", "topic", "before", "limit", "post"] };

function check(ok: unknown): asserts ok {
  if (!ok) throw new Failure(400, "Invalid request.");
}
const matches = (v: unknown, pattern: RegExp) => { check(typeof v === "string" && pattern.test(v)); return v; };
const whole = (v: unknown, max: number) => { check(typeof v === "number" && Number.isSafeInteger(v) && v >= 1 && v <= max); return String(v); };

export async function messageBoard(b: Record<string, unknown>, api: Api, member?: MemberScope): Promise<FeedReply | ThreadReply> {
  check(Object.keys(b).every(k => k === "op" || k === "project" || messageBoardOps["message-board"]!.includes(k)));
  const factory = matches(b.factory, /^[A-Za-z0-9_.:@+-]{1,160}$/);
  if (member && !member.factories.includes(factory)) throw new Failure(404, "Factory not found.");
  const query = new URLSearchParams();
  if (b.before !== undefined) query.set("before", matches(b.before, /^(?:-?\d{1,9}_)?\d{1,15}$/));
  let path = "/factories/" + encodeURIComponent(factory) + "/board";
  if (b.post !== undefined) {
    check(b.sort === undefined && b.topic === undefined && b.limit === undefined);
    path += "/" + whole(b.post, Number.MAX_SAFE_INTEGER);
  } else {
    if (b.sort !== undefined) { check((sorts as readonly unknown[]).includes(b.sort)); query.set("sort", b.sort as string); }
    if (b.topic !== undefined) query.set("topic", matches(b.topic, /^[a-z0-9][a-z0-9-]{0,39}$/));
    if (b.limit !== undefined) query.set("limit", whole(b.limit, 100));
  }
  let value: unknown;
  try { value = await api<unknown>(path + (query.size ? "?" + query : "")); }
  catch (e) {
    if (!(e instanceof Failure) || ![404, 405, 501].includes(e.status)) throw e;
    // The host names a missing post. Any other refusal of the route is a host from before the board.
    return { status: b.post !== undefined && e.code === "task_not_found" ? "gone" : "unsupported" };
  }
  const decoded = b.post !== undefined ? decodeThread(value) : decodeFeed(value);
  if (!decoded) throw new Failure(502, "The host returned an unexpected message board.");
  return decoded;
}

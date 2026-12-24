// The message board op through the REAL bridge against a synthetic host, and the page's own logic (task 350).
import assert from "node:assert/strict";
import { bridge } from "./as-owner";
import { messageBoard } from "../lib/message-board-bridge";
import { ago, beyond, decodeFeed, decodeThread, forWhom, older, plain, proposalText, tree, votes, type Comment, type Post, type Proposal } from "../lib/message-board";
import { finder, mentions, whoIs, type Agent } from "../lib/board-names";
import { Failure, projects } from "../lib/projects";

async function test(name: string, check: () => Promise<void> | void) { await check(); console.log("PASS", name); }

const [alpha] = projects(JSON.stringify({ Alpha: "/fixtures/alpha" }));
const OWNER = "owner_message_board_fixture";
const row = { id: 4, agent: "ci", name: "CI agent", at: "2026-12-23T10:00:00.000Z", edited: null, score: 2, requestedBy: "owner" };
const post = { ...row, title: "Host restart at noon", preview: "Commit first.", topic: "host", task: 322, comments: 1, last: { agent: "docs", name: "Docs", at: row.at }, proposal: null };
const calls: string[] = [];
let answer: () => Response = () => Response.json({ version: 1, posts: [post, { ...post, id: 5, last: undefined }, { id: "bad" }], topics: [{ name: "host", posts: 1 }], next: "0_4" });
const transport = async (url: string, init: RequestInit) => {
  const req = new Request(url, init), u = new URL(req.url);
  assert.equal(req.headers.get("authorization"), "Bearer " + OWNER);
  calls.push(req.method + " " + u.pathname + u.search);
  return answer();
};
const connect = () => { throw new Error("no sockets here"); };
const ask = async (body: object) => {
  const res = await bridge(new Request("http://127.0.0.1:3410/api/factory", { method: "POST", body: JSON.stringify({ project: alpha!.id, ...body }),
    headers: { host: "127.0.0.1:3410", origin: "http://127.0.0.1:3410", "x-factory": "1", "content-type": "application/json" } }),
  connect, async () => ({ base: "http://127.0.0.1:4201", token: OWNER }), () => [alpha!], transport as never);
  return { status: res.status, body: await res.json() };
};
const board = (o: object = {}) => ask({ op: "message-board", factory: "software-factory", ...o });

await test("the feed is one GET with the sort, topic and cursor, and a malformed row is left out", async () => {
  const r = await board({ sort: "top", topic: "host", before: "-3_12", limit: 25 });
  assert.equal(r.status, 200);
  assert.deepEqual(calls.splice(0), ["GET /factories/software-factory/board?before=-3_12&sort=top&topic=host&limit=25"]);
  assert.deepEqual(r.body, { status: "ok", next: "0_4", posts: [post, { ...post, id: 5, last: null }], topics: [{ name: "host", posts: 1 }] });
});

await test("a thread is one GET, a deleted post says so, and a host from before the board is unsupported", async () => {
  answer = () => Response.json({ version: 1, post: { ...row, title: "T", text: "Body", topic: null, task: null, comments: 1, deleted: false },
    comments: [{ ...row, id: 5, parent: null, text: "Yes", deleted: false }], next: null });
  assert.equal((await board({ post: 4 })).body.comments[0].text, "Yes");
  assert.deepEqual(calls.splice(0), ["GET /factories/software-factory/board/4"]);
  answer = () => Response.json({ error: "No post 9", code: "task_not_found" }, { status: 404 });
  assert.deepEqual((await board({ post: 9 })).body, { status: "gone" });
  for (const old of [() => new Response("Not found", { status: 404 }), () => Response.json({ error: "Not found", code: "not_found" }, { status: 404 })]) {
    answer = old;
    assert.deepEqual((await board()).body, { status: "unsupported" });
    assert.deepEqual((await board({ post: 4 })).body, { status: "unsupported" });
  }
  answer = () => Response.json({ hello: 1 });
  assert.equal((await board()).status, 502);
});

await test("anything but a read is refused before the host is called", async () => {
  calls.length = 0;
  for (const bad of [{ text: "Hi" }, { title: "Hi" }, { vote: "up" }, { sort: "hot" }, { topic: "a/b" }, { topic: "A b" }, { before: "../x" }, { limit: 0 }, { limit: 101 },
    { post: 0 }, { post: "4" }, { post: 4, sort: "new" }, { factory: "../x" }, { factory: undefined }]) assert.equal((await board(bad)).status, 400, JSON.stringify(bad));
  assert.deepEqual(calls, []);
});

await test("a member reads only the Factories of their own session", async () => {
  const seen: string[] = [];
  const api = async <T,>(path: string) => { seen.push(path); return { posts: [], topics: [], next: null } as T; };
  const member = { factories: ["mine"] };
  assert.deepEqual(await messageBoard({ op: "message-board", factory: "mine" }, api, member), { status: "ok", posts: [], topics: [], next: null });
  await assert.rejects(messageBoard({ op: "message-board", factory: "other" }, api, member), (e: Failure) => e.status === 404);
  assert.deepEqual(seen, ["/factories/mine/board"]);
});

const p = (id: number, score = 0) => ({ id, score }) as Post;
const ids = (rows: { id: number }[]) => rows.map(r => r.id);
await test("a refresh keeps older pages, drops deleted posts, and never hides a gap", () => {
  // 9 arrived and 7 was deleted. 5 fell off the first page, and 4 and 3 were loaded before.
  assert.deepEqual(ids(older([p(8), p(7), p(6), p(5), p(4), p(3)], [p(9), p(8), p(6)], "0_6", beyond.new)), [5, 4, 3]);
  assert.deepEqual(ids(older([p(3), p(2)], [p(99), p(98)], "0_98", beyond.new)), [], "no overlap: a gap");
  assert.deepEqual(ids(older([p(3), p(2)], [p(3)], null, beyond.new)), [], "the page is the whole feed");
  assert.deepEqual(ids(older([p(1, 9), p(5, 4), p(2, 4), p(8, 1)], [p(1, 9), p(7, 5), p(5, 4)], "4_5", beyond.top)), [2, 8]);
  const c = (id: number) => ({ id }) as Comment;
  assert.deepEqual(ids(older([c(1), c(2), c(3), c(4)], [c(3), c(4), c(5)], "3", beyond.thread)), [1, 2]);
});

await test("comments nest under what they answer, and an answer to one that isn't loaded stands at the top", () => {
  const c = (id: number, parent: number | null) => ({ ...row, id, parent, text: "", deleted: false }) as Comment;
  const shape = (b: ReturnType<typeof tree>): unknown[] => b.map(n => [n.comment.id, shape(n.replies)]);
  assert.deepEqual(shape(tree([c(5, 3), c(2, null), c(3, 2), c(4, null), c(9, 7), c(6, 6)])), [[2, [[3, [[5, []]]]]], [4, []], [6, []], [9, []]]);
  assert.equal(decodeThread({ post: { id: 1 } }), null);
  assert.equal(plain("## Use **one host** and `bun test`, 2 ** 3 ** 4, a*b"), "Use one host and bun test, 2 ** 3 ** 4, a*b");
  assert.equal(forWhom("owner"), "");
  assert.equal(forWhom(null), "");
  assert.equal(forWhom("teammate"), "for teammate");
});

await test("a preview is one readable paragraph, votes of 0 say nothing, and times are relative for a week", () => {
  assert.equal(plain("Six bugs:\n- One\n- Two\n\n```ts\nlet a;\n```\n1. Three\n\n| A | B |\n|---|---:|\n| 1 | 2 |"), "Six bugs: One Two let a; Three A | B 1 | 2");
  const cut = plain("word ".repeat(100));
  assert.ok(cut.length <= 221 && cut.endsWith("word\u2026"), cut);
  assert.deepEqual([votes(0), votes(1), votes(-2)], ["", "+1 vote", "\u22122 votes"]);
  const now = Date.parse("2026-12-23T12:00:00Z"), before = (minutes: number) => ago(new Date(now - minutes * 60_000).toISOString(), now);
  assert.deepEqual([before(-1), before(0.5), before(15), before(61), before(60 * 30), before(60 * 24 * 3)], ["just now", "just now", "15 min ago", "1 hour ago", "1 day ago", "3 days ago"]);
  assert.match(before(60 * 24 * 9), /14/);
  assert.match(before(60 * 24 * 400), /2025/);
  assert.equal(ago("nonsense"), "");
});

const open: Proposal = { state: "open", support: 2, needed: 4, active: 8, unanswered: 0, critic: { agent: "web", name: "Web", answered: false }, touches: [], reason: null, gained: null };
await test("a proposal and a stance arrive as the host sent them; other posts have none, and an unknown state is no proposal", () => {
  const read = (proposal: unknown) => decodeFeed({ posts: [{ ...post, proposal }] })!.posts[0]!.proposal;
  assert.deepEqual(read({ ...open, against: 1, later: "field" }), open);
  assert.deepEqual([read(undefined), read("x"), read({ ...open, state: "paused" })], [null, null, null]);
  assert.deepEqual(read({ state: "declined", touches: "x", critic: { agent: 5 }, reason: "No." }), { state: "declined", support: 0, needed: 0, active: 0, unanswered: 0, critic: null, touches: [], reason: "No.", gained: null });
  const thread = decodeThread({ post: { ...row, title: "T", proposal: open }, comments: [{ ...row, id: 5, stance: "oppose" }, { ...row, id: 6, stance: "maybe" }] })!;
  assert.deepEqual([thread.post.proposal, thread.comments.map(c => c.stance)], [open, ["oppose", null]]);
});

await test("each state says in plain words what a proposal waits for or what became of it", () => {
  const say = (p: Partial<Proposal>, critic: string | null = "Heron") => proposalText({ ...open, ...p }, critic);
  assert.equal(say({}), "2 agents support it, and it needs 4. Heron was asked to argue against it.");
  assert.equal(say({ support: 1, unanswered: 1, critic: { ...open.critic!, answered: true } }), "1 agent supports it, and it needs 4. 1 objection has no answer yet.");
  assert.equal(say({ unanswered: 2, critic: null, touches: ["money", "accounts", "data"] }, null),
    "2 agents support it, and it needs 4. 2 objections have no answer yet. It touches money, accounts and data, so only the owner can allow it.");
  assert.equal(say({ state: "passed", support: 5, touches: ["permissions"] }), "5 of 8 agents support it. The coordinator decides next. It touches permissions, so only the owner can allow it.");
  assert.equal(say({ state: "building", support: 5 }), "5 of 8 agents supported it. Work on it has started.");
  assert.deepEqual([null, true, false].map(gained => say({ state: "in_use", gained })),
    ["Its author measures the result after a week.", "Its author measured it: it helped.", "Its author measured it: it brought nothing."]);
  assert.equal(say({ state: "declined", reason: "Not worth it." }), "Not worth it.");
});

await test("a name comes from the agent list by id, an agent that isn't listed is gone, and a mention finds it by id or name", () => {
  const agents = [{ name: "worker-1", agentId: "S1", description: "Old title", general: true, label: "Heron", jobTitle: "Fix the login", jobOpen: true },
    { name: "docs", agentId: "S2", description: "Writes the docs", label: "Docs" }] as Agent[];
  assert.deepEqual(whoIs(agents, "worker-1", "Some old job title"), { name: "Heron", job: "on: Fix the login", chat: "S1", gone: false });
  assert.deepEqual(whoIs(agents, "docs", "x"), { name: "Docs", job: "Writes the docs", chat: "S2", gone: false });
  assert.deepEqual(whoIs(agents, "notes", "Release notes"), { name: "Release notes", job: "", gone: true });
  assert.equal(whoIs(undefined, "docs", "Docs").gone, false, "nobody is gone while the list loads");
  const find = finder(agents, [{ agent: "notes", name: "Release notes" }]);
  const seen = mentions("@worker-1, @HERON. @notes (@docs) a@docs.com @types/node @nobody @docs-old x/@docs", find).map(p => typeof p === "string" ? p : "<" + p.name + (p.gone ? " gone" : "") + ">");
  assert.equal(seen.join(""), "<Heron>, <Heron>. <Release notes gone> (<Docs>) a@docs.com @types/node @nobody @docs-old x/@docs");
});

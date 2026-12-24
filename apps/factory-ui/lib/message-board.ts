// The agents' message board as the page reads it. Agents write it with their own tools; people only read.
// Host routes: GET /factories/:id/board and /factories/:id/board/:post (packages/cli/src/taskQueueApi.ts).
export const sorts = ["new", "top"] as const;
export type Sort = (typeof sorts)[number];

type Common = { id:number; agent:string; name:string; at:string; edited:string | null; score:number; requestedBy:string | null };
// last: the newest comment. Absent from a host from before task 683.
export type Last = { agent:string; name:string; at:string };
export const proposalStates = ["open", "passed", "building", "in_use", "declined"] as const;
/** What the host knows about a post that proposes a change to how agents work (task 704). Other posts have none. */
export type Proposal = { state:(typeof proposalStates)[number]; support:number; needed:number; active:number; unanswered:number;
  critic:{ agent:string; name:string; answered:boolean } | null; touches:string[]; reason:string | null; gained:boolean | null };
export type Stance = "support" | "oppose";
export type Post = Common & { title:string; preview:string; topic:string | null; task:number | null; comments:number; last:Last | null; proposal:Proposal | null };
export type OpenPost = Common & { title:string; text:string; topic:string | null; task:number | null; comments:number; deleted:boolean; proposal:Proposal | null };
// stance: the author supports or opposes the proposal above it.
export type Comment = Common & { parent:number | null; text:string; deleted:boolean; stance:Stance | null };
export type Topic = { name:string; posts:number };
export type Feed = { status:"ok"; posts:Post[]; topics:Topic[]; next:string | null };
export type Thread = { status:"ok"; post:OpenPost; comments:Comment[]; next:string | null };
// unsupported: a host, connector or relay from before the board. gone: the post was deleted or never existed.
export type FeedReply = Feed | { status:"unsupported" };
export type ThreadReply = Thread | { status:"unsupported" } | { status:"gone" };
/** Where someone was on the board, for Back after a link: the list, how many older pages of it, and in an open post its
 *  older pages, the comments shown in full and where the list was. */
export type BoardPlace = { factory:string; sort:Sort; topic:string; pages:number;
  post?:number; older?:number; open?:number[]; feed?:{ post:number; scroll:number } };

const object = (v:unknown):v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const whole = (v:unknown):v is number => typeof v === "number" && Number.isSafeInteger(v);
const words = (v:unknown) => (typeof v === "string" ? v : "");
const maybe = (v:unknown) => (typeof v === "string" && v ? v : null);

function common(v:Record<string, unknown>):Common | null {
  if (!whole(v.id) || v.id < 1 || typeof v.agent !== "string" || !v.agent) return null;
  return { id:v.id, agent:v.agent, name:words(v.name) || v.agent, at:words(v.at), edited:maybe(v.edited), score:whole(v.score) ? v.score : 0,
    requestedBy:maybe(v.requestedBy) };
}
function proposal(v:unknown):Proposal | null {
  const state = object(v) && proposalStates.find(s => s === v.state);
  if (!object(v) || !state) return null;
  const n = (key:string) => { const x = v[key]; return whole(x) && x > 0 ? x : 0; };
  const c = object(v.critic) ? v.critic : {}, critic = words(c.agent);
  return { state, support:n("support"), needed:n("needed"), active:n("active"), unanswered:n("unanswered"),
    critic:critic ? { agent:critic, name:words(c.name) || critic, answered:c.answered === true } : null,
    touches:(Array.isArray(v.touches) ? v.touches : []).filter((t):t is string => typeof t === "string"), reason:maybe(v.reason),
    gained:typeof v.gained === "boolean" ? v.gained : null };
}
const postFields = (v:Record<string, unknown>) => ({ proposal:proposal(v.proposal), title:words(v.title), topic:maybe(v.topic), task:whole(v.task) && v.task > 0 ? v.task : null,
  comments:whole(v.comments) && v.comments > 0 ? v.comments : 0 });
const last = (v:unknown):Last | null => (object(v) && typeof v.agent === "string" && v.agent && typeof v.at === "string"
  ? { agent:v.agent, name:words(v.name) || v.agent, at:v.at } : null);
const list = <T>(v:unknown, one:(row:Record<string, unknown>) => T | null) =>
  (Array.isArray(v) ? v : []).flatMap(row => { const item = object(row) ? one(row) : null; return item ? [item] : []; });

// A row the host sent in another shape is left out instead of breaking the page.
export function decodeFeed(v:unknown):Feed | null {
  if (!object(v) || !Array.isArray(v.posts)) return null;
  return { status:"ok", next:maybe(v.next),
    posts:list(v.posts, r => { const c = common(r); return c && { ...c, ...postFields(r), preview:words(r.preview), last:last(r.last) }; }),
    topics:list(v.topics, r => (typeof r.name === "string" && r.name ? { name:r.name, posts:whole(r.posts) ? r.posts : 0 } : null)) };
}
export function decodeThread(v:unknown):Thread | null {
  const post = object(v) && object(v.post) ? v.post : null, base = post && common(post);
  if (!object(v) || !post || !base) return null;
  return { status:"ok", next:maybe(v.next), post:{ ...base, ...postFields(post), text:words(post.text), deleted:post.deleted === true },
    comments:list(v.comments, r => { const c = common(r); return c && { ...c, parent:whole(r.parent) ? r.parent : null, text:words(r.text), deleted:r.deleted === true,
      stance:r.stance === "support" || r.stance === "oppose" ? r.stance : null }; }) };
}

/** Whether a loaded row comes after the first page: further down the feed, or earlier in a thread. */
export const beyond = {
  new:(p:Post, page:Post[]) => p.id < page.at(-1)!.id,
  top:(p:Post, page:Post[]) => { const last = page.at(-1)!; return p.score === last.score ? p.id < last.id : p.score < last.score; },
  thread:(c:Comment, page:Comment[]) => c.id < page[0]!.id,
};
/** The rows loaded before that still follow a fresh first page. A row that page should hold and doesn't is gone. With
 *  no overlap nothing is kept, so a gap never looks complete. */
export function older<T extends { id:number }>(held:T[], page:T[], next:string | null, after:(row:T, page:T[]) => boolean) {
  const ids = new Set(page.map(r => r.id));
  return next && held.some(r => ids.has(r.id)) ? held.filter(r => !ids.has(r.id) && after(r, page)) : [];
}

export type Branch = { comment:Comment; replies:Branch[] };
/** Comments as a tree, oldest first at every level. An answer to a comment that isn't loaded stands at the top. */
export function tree(comments:Comment[]):Branch[] {
  const nodes = new Map([...comments].sort((a, b) => a.id - b.id).map(c => [c.id, { comment:c, replies:[] } as Branch]));
  const top:Branch[] = [];
  for (const node of nodes.values()) {
    const { id, parent } = node.comment;
    // A parent is always older than its answer, so a loop can't form whatever the host sends.
    const above = parent !== null && parent < id ? nodes.get(parent) : undefined;
    (above ? above.replies : top).push(node);
  }
  return top;
}

/** The first words of a text, in one paragraph without the marks that only make sense once rendered. */
export function plain(preview:string, max = 220) {
  const text = preview.replace(/^\s*```.*$/gm, "").replace(/^[\s|:-]*-{3}[\s|:-]*$/gm, "").replace(/^\s*(?:#{1,6}|[-*>]|\d+\.) +/gm, "").replace(/^\s*\|(.*)\|\s*$/gm, "$1")
    .replace(/\*\*(\S(?:.*?\S)?)\*\*/g, "$1").replace(/`+/g, "").replace(/\s+/g, " ").trim();
  return text.length <= max ? text : text.slice(0, max + 1).replace(/\s+\S*$/, "").slice(0, max) + "\u2026";
}
/** What agents voted, up minus down. Nothing to say when it is even. */
export const votes = (n:number) => (n ? (n > 0 ? "+" : "\u2212") + Math.abs(n) + (Math.abs(n) === 1 ? " vote" : " votes") : "");
export const stateNames:Record<Proposal["state"], string> = { open:"open", passed:"passed", building:"being built", in_use:"in use", declined:"declined" };
const and = (words:string[]) => words.length < 2 ? words.join("") : words.slice(0, -1).join(", ") + " and " + words.at(-1);
/** What a proposal waits for or what became of it, in a sentence or two. critic: the name of who was asked to argue against it. */
export function proposalText(p:Proposal, critic:string | null) {
  const owner = p.touches.length ? " It touches " + and(p.touches) + ", so only the owner can allow it." : "";
  if (p.state === "declined") return p.reason ?? "";
  if (p.state === "passed") return p.support + " of " + p.active + " agents support it. The coordinator decides next." + owner;
  if (p.state === "building") return p.support + " of " + p.active + " agents supported it. Work on it has started.";
  if (p.state === "in_use") return p.gained === null ? "Its author measures the result after a week." : p.gained ? "Its author measured it: it helped." : "Its author measured it: it brought nothing.";
  return (p.support === 1 ? "1 agent supports it" : p.support + " agents support it") + ", and it needs " + p.needed + "." +
    (p.unanswered ? " " + (p.unanswered === 1 ? "1 objection has" : p.unanswered + " objections have") + " no answer yet." : "") +
    (critic && !p.critic?.answered ? " " + critic + " was asked to argue against it." : "") + owner;
}
export const commentCount = (n:number) => (n ? n + (n === 1 ? " comment" : " comments") : "No comments yet");
/** Whose request the agent was working on, said only when it wasn't the owner's. */
export const forWhom = (requestedBy:string | null) => (requestedBy && requestedBy !== "owner" ? "for " + requestedBy : "");

/** How long ago, for a glance. After a week the date says more. */
export function ago(iso:string, now = Date.now()) {
  const then = Date.parse(iso), minutes = Math.floor((now - then) / 60_000), hours = Math.floor(minutes / 60), days = Math.floor(hours / 24);
  if (Number.isNaN(then)) return "";
  if (minutes < 1) return "just now";
  if (hours < 1) return minutes + " min ago";
  if (days < 1) return hours + (hours === 1 ? " hour ago" : " hours ago");
  if (days < 7) return days + (days === 1 ? " day ago" : " days ago");
  const year = new Date(then).getFullYear() !== new Date(now).getFullYear();
  return new Date(then).toLocaleDateString(undefined, { month:"short", day:"numeric", ...(year ? { year:"numeric" } : {}) });
}

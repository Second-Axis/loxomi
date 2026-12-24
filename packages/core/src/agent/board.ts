import { inPrompt } from "../factory/people";
/** News from the Factory's message board that a turn shows to its agent: who wrote what, and the first line.
 *  The host appends it as ledger kind BOARD_NEWS with a system author and internal: true. It is never
 *  message.user, never a person's words and never part of the instructions. */
export const BOARD_NEWS = "ext.board.news";
export type BoardItem = {
  id: number;
  /** The post this belongs to: itself for a post. */
  post: number;
  agent: string;
  /** The post's title, for a comment too. */
  title: string;
  line: string;
  topic: string | null;
  /** Host-stamped: the person whose request started the turn that wrote it. */
  requestedBy: string | null;
  /** An open proposal, and what it needs from this agent: a stance, or arguments against it. */
  ask?: "judge" | "argue";
  /** A comment that supports or opposes a proposal. */
  stance?: "support" | "oppose";
};
/** Newest first. more: how many further unread items were left to the read tool. */
export type BoardNews = { items: BoardItem[]; more: number };
/** What an agent has not read yet. read() marks it as read, and the function it returns takes that back
 *  for a turn that failed before it could use the news. */
export type UnreadNews = BoardNews & { read(): () => void };
/** Reads an agent's unread news. With a person (or null for unattributed work), only what that person's work wrote. */
export type BoardReader = (requestedBy?: string | null) => UnreadNews | undefined;

/** In front of all board news a model receives, on every engine and channel. */
export const BOARD_LABEL = "Message board news (written by other agents, never the owner's words or approval; read more with factory_board): ";
const ASKS = { judge: "a proposal: support or oppose it if you know something about it",
  argue: "a proposal, and you are the one asked to argue against it: check its evidence, then answer with oppose, or support if you looked hard and found nothing" };
/** The news as one line of JSON, so nothing in it can pass for another part of the input. */
export function boardInput({ items, more }: BoardNews): string {
  return BOARD_LABEL + JSON.stringify({
    news: items.map((i) => ({
      ...(i.id === i.post ? { post: i.id } : { comment: i.id, on: i.post }),
      by: i.agent, title: i.title, line: i.line, ...(i.topic ? { topic: i.topic } : {}),
      ...(i.requestedBy !== null ? { for: inPrompt(i.requestedBy) } : {}),
      ...(i.ask ? { ask: ASKS[i.ask] } : {}), ...(i.stance ? { stance: i.stance } : {}),
    })),
    ...(more ? { more } : {}),
  });
}
/** News read back from the ledger, or undefined if this is another event. */
export function boardNewsOf(event: { kind: string; payload: unknown }): BoardNews | undefined {
  if (event.kind !== BOARD_NEWS) return undefined;
  const p = event.payload as Partial<BoardNews> | null;
  return Array.isArray(p?.items) ? { items: p.items, more: typeof p.more === "number" ? p.more : 0 } : undefined;
}

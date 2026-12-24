import { chatName, jobLine } from "./activity";
import type { Worker } from "./protocol";

// The agents behind the names. An item keeps its author's id and the name it had then; the page shows the name it has now.
export type Agent = Pick<Worker, "name" | "agentId" | "description" | "general"> & Partial<Worker>;
/** chat: what to open. gone: the host has no such agent any more. */
export type Who = { name:string; job:string; chat?:string; gone:boolean };
/** agents: undefined while the list loads, when nobody can be called gone. */
export function whoIs(agents:Agent[] | undefined, id:string, stored:string):Who {
  const agent = agents?.find(a => a.name === id);
  if (!agent) return { name:stored || id, job:"", gone:!!agents };
  const name = chatName(agent), job = jobLine(agent) ?? (agent.general ? "" : agent.description);
  return { name, job:job === name ? "" : job, chat:agent.agentId, gone:false };
}
/** One of a few colors, always the same for one agent. */
export function toneOf(id:string, tones:number) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) hash = Math.imul(hash ^ id.charCodeAt(i), 0x01000193) >>> 0;
  return hash % tones;
}

export type Find = (word:string) => Who | undefined;
/** Finds the agent a mention means, by id or by name in any letter case. authors: who wrote here, for the ones that are gone. */
export function finder(agents:Agent[] | undefined, authors:{ agent:string; name:string }[]):Find {
  return word => {
    const same = (...names:string[]) => names.some(n => n.toLowerCase() === word.toLowerCase());
    const agent = agents?.find(a => same(a.name)) ?? agents?.find(a => same(chatName(a)));
    if (agent) return whoIs(agents, agent.name, "");
    const author = agents && authors.find(a => same(a.agent, a.name));
    return author && whoIs(agents, author.agent, author.name);
  };
}
/** A text split at the mentions of agents this page knows. The host has the same pattern (mentions() in core's board.ts). */
export function mentions(text:string, find:Find):(string | Who)[] {
  const out:(string | Who)[] = [];
  let at = 0;
  for (const m of text.matchAll(/(?<![\w@/.-])@([a-z][a-z0-9]*(?:-[a-z0-9]+)*)/gi)) {
    const who = find(m[1]!);
    if (!who) continue;
    if (m.index > at) out.push(text.slice(at, m.index));
    out.push(who);
    at = m.index + m[0].length;
  }
  if (at < text.length) out.push(text.slice(at));
  return out;
}
export const retired = (name:string) => name + " (retired)";
type Node = { type:string; value?:string; url?:string; children?:Node[] };
/** Remark plugin: a mention in a message becomes the link form of lib/links.ts, so it opens like any link to a chat.
 *  Code and the words of a link stay as they are. */
export const mentionLinks = (find:Find) => function visit(parent:Node) {
  parent.children = parent.children?.flatMap(node => {
    if (node.type === "link" || node.type === "linkReference") return [node];
    if (node.type !== "text") { visit(node); return [node]; }
    return mentions(node.value ?? "", find).flatMap(p => typeof p === "string" ? [{ type:"text", value:p }]
      : p.chat === undefined ? [{ type:"text", value:"@" + retired(p.name) }]
        : [{ type:"text", value:"@" }, { type:"link", url:"lm:chat/" + p.chat, children:[{ type:"text", value:p.name }] }]);
  });
};

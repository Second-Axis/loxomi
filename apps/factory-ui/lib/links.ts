// Links to places in LM, in an agent's text (task 645): [name](lm:chat/<agentId>) and [Task #12](lm:task/12). The host makes
// them (packages/core/src/links.ts). The id decides where a link goes, and the page says where that is. The iPhone app has
// the same rule (apps/ios/LM/Core/Links.swift).
export type Target = { kind:"chat"; id:string } | { kind:"task"; id:number };

export function targetOf(href:string | undefined):Target | undefined {
  const [, kind, id] = /^lm:(chat|task)\/([\w-]{1,80})$/.exec(href ?? "") ?? [];
  if (kind === "chat") return { kind, id:id! };
  return kind === "task" && /^[1-9]\d{0,14}$/.test(id!) ? { kind, id:Number(id) } : undefined;
}
export const taskName = (id:number) => "Task #" + id;

// The words may hold escapes and one level of brackets.
const LINK = String.raw`\[((?:\\.|\[[^[\]\n]*\]|[^[\]\\\n])*)\]\((lm:(?:chat|task)\/[\w-]{1,80})\)`;
export type Part = string | { target:Target; words:string };
/** Text that isn't read as Markdown, split at its links. Everything else stays as written. */
export function parts(text:string):Part[] {
  const out:Part[] = [];
  let at = 0;
  for (const m of text.matchAll(new RegExp(LINK, "g"))) {
    const target = targetOf(m[2]);
    if (!target) continue;
    if (m.index > at) out.push(text.slice(at, m.index));
    out.push({ target, words:m[1]!.replace(/\\([!-/:-@[-`{-~])/g, "$1") });
    at = m.index + m[0].length;
  }
  if (at < text.length) out.push(text.slice(at));
  return out;
}
/** The words alone, for a place that shows no links. */
export const withoutLinks = (text:string) => parts(text).map(p => typeof p === "string" ? p : p.words).join("");

/** The first sentence, whitespace collapsed, at most 240 characters. A link in it stays whole. */
export function firstSentence(text:string) {
  const flat = text.replace(/\s+/g, " ").trim();
  const first = flat.match(new RegExp("^(?:" + LINK + "|(?!" + LINK + ").)+?[.!?][\"'\u201d\u2019)]*(?=\\s|$)"))?.[0] ?? flat;
  const cut = [...first.matchAll(new RegExp(LINK, "g"))].find(m => m.index < 240 && m.index + m[0].length > 240);
  return first.slice(0, cut?.index ?? 240).trim();
}

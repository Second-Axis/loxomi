// Links to places in LM, inside an agent's Markdown (task 645):
//   [Fix the login page](lm:chat/<agentId>)   an agent's chat
//   [Task #12](lm:task/12)                    a task's Queue card
// The id decides where a link goes. The web page (apps/factory-ui/lib/links.ts) and the iPhone app
// (apps/ios/LM/Core/Links.swift) show the chat's name from their own directory, never the written words.
// Where "lm:" isn't known, the words show as plain text.

/** The words may hold escapes and one level of brackets. */
const LINK = /\[((?:\\.|\[[^[\]\n]*\]|[^[\]\\\n])*)\]\(lm:(?:chat|task)\/[\w-]{1,80}\)/g;

/** A link as Markdown. The name shows as it is, whatever characters it has. */
export const lmLink = (kind: "chat" | "task", id: string, name: string) =>
  "[" + name.replace(/\s+/g, " ").trim().replace(/[\\`*_[\]<>|~]|&(?=#?\w+;)/g, "\\$&") + "](lm:" + kind + "/" + id + ")";

/** Text for a place that shows no links, such as a one-line preview: each link becomes its words. */
export const withoutLinks = (text: string) =>
  text.includes("](lm:") ? text.replace(LINK, (_, words: string) => words.replace(/\\([!-/:-@[-`{-~])/g, "$1")) : text;

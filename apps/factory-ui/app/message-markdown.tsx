import Markdown, { defaultUrlTransform, type Components, type Options } from "react-markdown";
import remarkGfm from "remark-gfm";
import { targetOf } from "../lib/links";
import { PlaceLink } from "./chat-links";

const components: Components = {
  img: ({ alt }) => <span>{alt || "Image omitted"}</span>,
  a: ({ children, href }) => {
    const place = targetOf(href);
    if (place) return <PlaceLink to={place}>{children}</PlaceLink>;
    return href && /^https?:\/\//i.test(href)
      ? <a target="_blank" rel="noreferrer noopener" href={href}>{children}</a> : <span>{children}</span>;
  },
  table: ({ children }) => (
    <div className="tableScroll" role="region" aria-label="Message table" tabIndex={0}>
      <table>{children}</table>
    </div>
  ),
  th: ({ children, style }) => <th scope="col" style={style}>{children}</th>,
};

type Node = { type:string; value?:string; children?:Node[] };
const holdsBlocks = new Set(["root", "blockquote", "listItem", "footnoteDefinition"]);

/** HTML in a message becomes text, exactly as written: List<String> and <summary> are the agent's words, and nothing
 *  of it reaches the page as an element. Only <br> breaks the line. The iPhone app has the same rule (withBreaks in
 *  apps/ios/LM/Core/Markdown.swift). */
const htmlAsText = () => function visit(parent:Node) {
  parent.children = parent.children?.flatMap(node => {
    if (node.type !== "html") { visit(node); return [node]; }
    const block = holdsBlocks.has(parent.type);
    const text = (node.value ?? "").split(block ? /<br\s*\/?>|\n/i : /<br\s*\/?>/i);
    const lines = block ? text.filter(line => line.trim()) : text;
    const words = lines.flatMap((value, i) => [...(i ? [{ type:"break" }] : []), ...(value ? [{ type:"text", value }] : [])]);
    return !block ? words : words.length ? [{ type:"paragraph", children:words }] : [];
  });
};

/** plugins: more remark plugins for one kind of message, such as the message board's mentions. */
export default function MessageMarkdown({ text, plugins = [] }: { text:string; plugins?:NonNullable<Options["remarkPlugins"]> }) {
  return <div className="markdown">
    <Markdown remarkPlugins={[[remarkGfm, { singleTilde:false }], htmlAsText, ...plugins]} components={components}
      urlTransform={url => targetOf(url) ? url : defaultUrlTransform(url)}>
      {text}
    </Markdown>
  </div>;
}

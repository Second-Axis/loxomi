import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";

const components: Components = {
  img: ({ alt }) => <span>{alt || "Image omitted"}</span>,
  a: ({ children, href }) => href && /^https?:\/\//i.test(href)
    ? <a target="_blank" rel="noreferrer noopener" href={href}>{children}</a> : <span>{children}</span>,
  table: ({ children }) => (
    <div className="tableScroll" role="region" aria-label="Message table" tabIndex={0}>
      <table>{children}</table>
    </div>
  ),
  th: ({ children, style }) => <th scope="col" style={style}>{children}</th>,
};

export default function MessageMarkdown({ text }: { text:string }) {
  return <div className="markdown">
    <Markdown skipHtml remarkPlugins={[[remarkGfm, { singleTilde:false }]]} components={components}>
      {text}
    </Markdown>
  </div>;
}

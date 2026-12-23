// Web search via Exa (https://exa.ai). Pure, so a question that only needs
// the web never leases a workspace — the same G1 guarantee the memory and
// skill tools keep.
//
// The tool is only offered to the model when a key is configured; a tool that
// always errors is worse than one that isn't there.

import type { ToolDef } from "./tools";

export interface WebSearchOpts {
  apiKey: string;
  /** Override for tests, or to route through the curl transport. */
  fetchFn?: typeof fetch;
  /** Results per search when the model doesn't say. */
  defaultResults?: number;
  /** Per-result text budget. Exa returns whole pages; unclipped, a handful of
   *  results can swamp the context window. */
  maxCharsPerResult?: number;
}

interface ExaResult {
  title?: string | null;
  url?: string;
  publishedDate?: string | null;
  author?: string | null;
  text?: string | null;
  highlights?: string[] | null;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

/** Render results as something a model reads well: source line, then body. */
export function formatResults(results: ExaResult[], maxChars: number): string {
  if (results.length === 0) return "no results";
  return results
    .map((r, i) => {
      const date = r.publishedDate ? ` · ${r.publishedDate.slice(0, 10)}` : "";
      const head = `[${i + 1}] ${r.title ?? "(untitled)"}${date}\n${r.url ?? ""}`;
      // Highlights are the passages Exa judged relevant; prefer them over raw
      // page text, which usually opens with nav furniture.
      const body =
        r.highlights && r.highlights.length > 0
          ? r.highlights.join(" … ")
          : (r.text ?? "").replace(/\s+/g, " ").trim();
      return body ? `${head}\n${clip(body, maxChars)}` : head;
    })
    .join("\n\n");
}

export function webSearchTool(opts: WebSearchOpts): ToolDef {
  const doFetch = opts.fetchFn ?? fetch;
  const defaultResults = opts.defaultResults ?? 5;
  const maxChars = opts.maxCharsPerResult ?? 1200;

  return {
    spec: {
      name: "web_search",
      description:
        "Search the web for current information — news, docs, releases, anything past your training data. Returns titles, URLs, and relevant excerpts.",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", description: "What to search for, in natural language." },
          numResults: { type: "number", description: `How many results (default ${defaultResults}, max 25).` },
        },
        required: ["query"],
      },
    },
    grounded: false,
    capability: () => "web:search",
    run: async (input, ctx) => {
      const { query, numResults } = input as { query: string; numResults?: number };
      if (typeof query !== "string" || query.trim().length === 0) return "error: query is required";
      const count = Math.min(Math.max(Math.trunc(numResults ?? defaultResults), 1), 25);

      let res: Response;
      try {
        res = await doFetch("https://api.exa.ai/search", {
          method: "POST",
          ...(ctx?.signal ? { signal: ctx.signal } : {}),
          headers: { "content-type": "application/json", "x-api-key": opts.apiKey },
          body: JSON.stringify({
            query,
            numResults: count,
            type: "auto",
            contents: { text: true, highlights: true },
          }),
        });
      } catch (e) {
        return `error: web search unreachable (${e instanceof Error ? e.message : String(e)})`;
      }

      if (!res.ok) {
        const detail = clip((await res.text().catch(() => "")).replace(/\s+/g, " ").trim(), 200);
        if (res.status === 401) return "error: Exa rejected the API key (401) — check EXA_API_KEY";
        if (res.status === 429) return "error: Exa rate limit reached (429) — try again shortly";
        return `error: Exa returned ${res.status}${detail ? `: ${detail}` : ""}`;
      }

      const body = (await res.json().catch(() => null)) as { results?: ExaResult[] } | null;
      if (!body?.results) return "error: unexpected response from Exa";
      return formatResults(body.results, maxChars);
    },
  };
}

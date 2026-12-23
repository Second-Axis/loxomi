import { describe, expect, test } from "bun:test";
import { formatResults, webSearchTool } from "../src/agent/websearch";
import { askUserTool } from "../src/agent/ask";
import type { ToolCtx } from "../src/agent/tools";

// The tool is pure, so nothing here ever needs a workspace; calling ctx
// .workspace() would be the bug we're guarding against.
const ctx = {
  workspace: () => {
    throw new Error("web_search must not lease a workspace");
  },
} as unknown as ToolCtx;

function stubFetch(handler: (url: string, init: RequestInit) => Response) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fn = (async (url: unknown, init: unknown) => {
    calls.push({ url: String(url), init: init as RequestInit });
    return handler(String(url), init as RequestInit);
  }) as unknown as typeof fetch;
  return { fn, calls };
}

const okBody = {
  results: [
    {
      title: "Bun 1.3 released",
      url: "https://bun.sh/blog/bun-v1.3",
      publishedDate: "2026-01-15T00:00:00.000Z",
      highlights: ["Bun 1.3 ships a faster SQLite driver"],
      text: "long page text that should be ignored when highlights exist",
    },
  ],
};

describe("web_search", () => {
  test("sends Exa the documented request shape", async () => {
    const { fn, calls } = stubFetch(() => new Response(JSON.stringify(okBody), { status: 200 }));
    const tool = webSearchTool({ apiKey: "k-123", fetchFn: fn });
    await tool.run({ query: "bun release notes", numResults: 3 }, ctx);

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.exa.ai/search");
    expect(calls[0]!.init.method).toBe("POST");
    expect((calls[0]!.init.headers as Record<string, string>)["x-api-key"]).toBe("k-123");
    const body = JSON.parse(String(calls[0]!.init.body));
    expect(body.query).toBe("bun release notes");
    expect(body.numResults).toBe(3);
    expect(body.contents).toEqual({ text: true, highlights: true });
  });

  test("is pure — never leases a workspace", async () => {
    const { fn } = stubFetch(() => new Response(JSON.stringify(okBody), { status: 200 }));
    const tool = webSearchTool({ apiKey: "k", fetchFn: fn });
    expect(tool.grounded).toBe(false);
    // ctx.workspace() throws; a passing call proves it was never touched.
    await expect(tool.run({ query: "x" }, ctx)).resolves.toContain("Bun 1.3");
  });

  test("clamps numResults into Exa's accepted range", async () => {
    const { fn, calls } = stubFetch(() => new Response(JSON.stringify(okBody), { status: 200 }));
    const tool = webSearchTool({ apiKey: "k", fetchFn: fn });
    await tool.run({ query: "a", numResults: 500 }, ctx);
    await tool.run({ query: "a", numResults: 0 }, ctx);
    expect(JSON.parse(String(calls[0]!.init.body)).numResults).toBe(25);
    expect(JSON.parse(String(calls[1]!.init.body)).numResults).toBe(1);
  });

  test("reports auth and rate-limit failures in words the model can act on", async () => {
    const unauthorized = webSearchTool({
      apiKey: "bad",
      fetchFn: stubFetch(() => new Response("nope", { status: 401 })).fn,
    });
    expect(await unauthorized.run({ query: "x" }, ctx)).toContain("401");

    const limited = webSearchTool({
      apiKey: "k",
      fetchFn: stubFetch(() => new Response("slow down", { status: 429 })).fn,
    });
    expect(await limited.run({ query: "x" }, ctx)).toContain("rate limit");
  });

  test("a network failure is an error string, not a thrown turn", async () => {
    const tool = webSearchTool({
      apiKey: "k",
      fetchFn: (async () => {
        throw new Error("ECONNREFUSED");
      }) as unknown as typeof fetch,
    });
    await expect(tool.run({ query: "x" }, ctx)).resolves.toContain("unreachable");
  });

  test("rejects an empty query before spending a request", async () => {
    const { fn, calls } = stubFetch(() => new Response("{}", { status: 200 }));
    const tool = webSearchTool({ apiKey: "k", fetchFn: fn });
    expect(await tool.run({ query: "   " }, ctx)).toContain("query is required");
    expect(calls).toHaveLength(0);
  });

  test("prefers highlights over raw page text and clips long bodies", () => {
    const out = formatResults(okBody.results, 1200);
    expect(out).toContain("Bun 1.3 ships a faster SQLite driver");
    expect(out).not.toContain("long page text");
    expect(out).toContain("2026-01-15");

    const long = formatResults([{ title: "t", url: "u", text: "x".repeat(5000) }], 100);
    expect(long.length).toBeLessThan(300);
    expect(long).toContain("…");
  });

  test("no results reads as no results, not as an error", () => {
    expect(formatResults([], 1200)).toBe("no results");
  });
});

// ask_user: one question per call. A model batching "(1)… (2)… (3)…" produces
// an unanswerable blob and forces a single reply to cover several decisions.
describe("ask_user", () => {
  const tool = askUserTool({
    ask: async (r) => ({ answer: `ok:${r.question}`, from: { kind: "user", id: "aakash" } }),
    roster: () => [
      { kind: "user", id: "aakash" },
      { kind: "user", id: "kabir" },
    ],
  });

  test("rejects several questions batched into one call", async () => {
    const out = await tool.run(
      { question: "(1) Where should it live? (2) Which stack? (3) What scope?" },
      ctx,
    );
    expect(String(out)).toContain("one question per call");
  });

  test("an agent working on a job decides itself, and only a person's own turn may ask", async () => {
    let asked = 0;
    const t = askUserTool({ chatOnly: true, ask: async () => { asked++; return { answer: "postgres", from: { kind: "user", id: "aakash" } }; } });
    const job = { ...ctx, author: { kind: "agent", id: "orchestrator" } } as typeof ctx;
    expect(await t.run({ question: "Which database?" }, job)).toContain("Decide yourself");
    expect(asked).toBe(0);
    expect(await t.run({ question: "Which database?" }, { ...ctx, author: { kind: "user", id: "aakash" } } as typeof ctx)).toContain("postgres");
  });

  test("accepts a single question", async () => {
    expect(await tool.run({ question: "Which database should we use?" }, ctx)).toContain("ok:");
  });

  test("refuses to address someone who is not in the session", async () => {
    const out = await tool.run({ question: "Which database?", of: "nobody" }, ctx);
    expect(String(out)).toContain("aakash, kabir");
  });

  test("attributes the answer to whoever actually replied", async () => {
    const t = askUserTool({
      ask: async () => ({ answer: "postgres", from: { kind: "user", id: "kabir" } }),
    });
    // The agent asked aakash; kabir answered. The model must be told that.
    expect(await t.run({ question: "Which database?", of: "aakash" }, ctx)).toBe("kabir answered: postgres");
  });

  test("is pure — asking never leases a workspace", () => {
    expect(tool.grounded).toBe(false);
  });
});

// Session 01KZFQ6T2J, second defect: the model wrote of: "Kabir" (prose
// capitalization, straight out of the memory note "frontend questions go to
// Kabir") against a roster holding "kabir" — and was told no such person
// exists while kabir sat in the session.
describe("ask_user addressing", () => {
  const roster = () => [
    { kind: "user" as const, id: "aakash" },
    { kind: "user" as const, id: "kabir" },
  ];

  test("matches participants case-insensitively", async () => {
    const t = askUserTool({
      ask: async (r) => ({ answer: `routed:${r.of}`, from: { kind: "user", id: "kabir" } }),
      roster,
    });
    const out = String(await t.run({ question: "Which UI library?", of: "Kabir" }, ctx));
    expect(out).not.toContain("error");
    expect(out).toContain("kabir answered");
  });

  test("routes with the CANONICAL id, not the model's spelling", async () => {
    // The server looks the addressee up in its member map by exact id; passing
    // "Kabir" through would fail there instead. Case must be fixed here.
    const seen: string[] = [];
    const t = askUserTool({
      ask: async (r) => {
        seen.push(r.of ?? "");
        return { answer: "ok", from: { kind: "user", id: "kabir" } };
      },
      roster,
    });
    await t.run({ question: "Which UI library?", of: "KABIR" }, ctx);
    expect(seen).toEqual(["kabir"]);
  });

  test("a genuinely absent person is still refused, with the live roster shown", async () => {
    const t = askUserTool({ ask: async () => ({ answer: "", from: { kind: "user", id: "x" } }), roster });
    const out = String(await t.run({ question: "q?", of: "priya" }, ctx));
    expect(out).toContain("nobody called 'priya'");
    expect(out).toContain("aakash, kabir");
  });
});

// A scripted OpenAI-compatible endpoint for the fundamentals suite.
//
// The point is determinism: the real provider turned "hi" into anything from
// 2 to 147 seconds, which makes end-to-end assertions impossible. This stub
// answers instantly and by script, so the suite tests the HARNESS — dock,
// echo, roster, question routing — never the model.
//
// It also RECORDS every request body it receives. That gives the suite the
// one assertion nothing else can make: what the model was actually shown.
// "The agent doesn't know kabir joined" is only testable by reading the
// context off the wire.

const recorded: unknown[] = [];

function sse(chunks: unknown[]): Response {
  const body = chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

const text = (s: string) => ({
  choices: [{ delta: { content: s } }],
  usage: { prompt_tokens: 10, completion_tokens: 5 },
});
const finish = { choices: [{ delta: {}, finish_reason: "stop" }] };
const toolCall = (name: string, args: unknown) => [
  {
    choices: [
      {
        delta: {
          tool_calls: [{ index: 0, id: `${name}:0`, function: { name, arguments: JSON.stringify(args) } }],
        },
      },
    ],
  },
  { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
];

const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  idleTimeout: 60,
  async fetch(req) {
    const url = new URL(req.url);
    // The suite reads back everything the "model" was shown.
    if (url.pathname === "/__requests") return Response.json(recorded);
    if (url.pathname !== "/chat/completions") return new Response("not found", { status: 404 });

    const body = (await req.json()) as { messages: Array<{ role: string; content?: string }> };
    recorded.push(body);

    const last = [...body.messages].reverse().find((m) => m.role === "user" && (m.content ?? "").length > 0);
    const lastText = last?.content ?? "";
    // A tool RESULT comes back as a tool-role message; if the newest message
    // is one, acknowledge and stop — that ends the tool round.
    const newest = body.messages[body.messages.length - 1] as { role: string; content?: string };
    if (newest.role === "tool") {
      return sse([text(`acknowledged: ${newest.content ?? ""}`), finish]);
    }
    // Scripted behaviours, keyed on the user's message.
    if (/ask kabir which database/i.test(lastText)) {
      // Deliberately capitalized: reproduces the model addressing people the
      // way prose does, which the roster must tolerate.
      return sse(toolCall("ask_user", { question: "Which database should we use?", of: "Kabir", options: ["postgres", "sqlite"] }));
    }
    if (/who is in this session/i.test(lastText)) {
      // Answer with whatever presence context was provided — the suite greps
      // the recorded request instead, but echoing helps eyeball failures.
      const joined = body.messages.filter((m) => (m.content ?? "").includes("joined the session")).length;
      return sse([text(`presence lines in my context: ${joined}`), finish]);
    }
    return sse([text(`pong: ${lastText.slice(0, 60)}`), finish]);
  },
});

console.log(JSON.stringify({ port: server.port }));

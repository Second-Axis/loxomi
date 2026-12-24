// #864 (#855): the composer no longer offers "Show current effort", the effort op can't run a query,
// and no host query or help text is printed under the composer. Synthetic fixtures only.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { renderToStaticMarkup } from "react-dom/server";

async function test(name: string, check: () => void | Promise<void>) {
  await check();
  console.log("PASS", name);
}

const { default: Composer } = await import("../app/composer");
const { UIProvider } = await import("../app/ui");
const { actionFeedback, rpc } = await import("../lib/client");
const { bridge } = await import("./as-owner");
const { projects } = await import("../lib/projects");

const composer = renderToStaticMarkup(<UIProvider>
  <Composer target="orchestrator" model="auto" disabled={false} busy={false} canChat owner running={false} reason=""
    act={async () => undefined} stop={() => {}}/>
</UIProvider>).replace(/<style[\s\S]*?<\/style>/g, "");
// #736 replaced the inline popover with the shared EffortMenu (shadcn DropdownMenu); its options are
// covered by tests/effort-menu.test.tsx. Here: the composer still offers no "Show current effort".
await test("the composer has no Show current effort; the effort trigger is the shared menu", () => {
  assert.doesNotMatch(composer, /Show current effort/);
  assert.match(composer, /aria-label="Reasoning effort"[^>]*aria-haspopup="menu"|aria-haspopup="menu"[^>]*aria-label="Reasoning effort"/);
  assert.doesNotMatch(composer, /aria-label="Provider"/, "the old provider tabs are gone");
});

await test("effort never prints feedback, whatever the args or host message", () => {
  for (const args of ["", "high", "codex high", "claude max", undefined, null, 3])
    for (const message of ["Codex high", "Usage: /effort [level]", "  ", "", undefined])
      assert.equal(actionFeedback("effort", { message }, args), null, JSON.stringify([args, message]));
  // Other error results still surface through actionFeedback.
  assert.deepEqual(actionFeedback("merge", { mergeOk:false, mergeOutput:"Conflict" }), { error:true, text:"Merge needs attention. Conflict" });
});

// A fake host behind the real bridge. rpc() goes through it via a stubbed fetch, so an error takes the
// same path the composer uses: rpc throws, and useAction shows the message as error feedback.
const [project] = projects(JSON.stringify({ Alpha: "/fixtures/alpha" }));
const token = "fixture_token";
const calls: { method: string; path: string; body?: unknown }[] = [];
let effortReply: () => Response = () => Response.json({ message:"Codex high" });
const host = async (url: string, init: RequestInit) => {
  const req = new Request(url, init);
  const path = new URL(req.url).pathname;
  const body = req.method === "GET" ? undefined : await req.json().catch(() => undefined);
  calls.push({ method: req.method, path, body });
  if (path === "/session/s") return Response.json({ sessionId:"s", role:"owner", streams:[{ streamId:"st_2" }] });
  if (path === "/session/s/effort") return effortReply();
  if (path === "/session/s/message") return Response.json({ accepted:true });
  return Response.json({ accepted:true });
};
const call = (params: Record<string, unknown>) => bridge(new Request("http://127.0.0.1:3410/api/factory", {
  method: "POST",
  headers: { host:"127.0.0.1:3410", origin:"http://127.0.0.1:3410", "x-factory":"1", "content-type":"application/json" },
  body: JSON.stringify({ project: project.id, session:"s", ...params }),
}), () => { throw new Error("no socket"); }, async () => ({ base:"http://127.0.0.1:1234", token }), () => [project], host);
const realFetch = globalThis.fetch;
globalThis.fetch = (async (_url: string, init: RequestInit) => call(JSON.parse(String(init.body)))) as typeof fetch;
const hostWrites = () => calls.filter(c => c.path.endsWith("/effort") || c.path.endsWith("/message")).length;

await test("bridge: effort with an empty or unlisted value is 400 with no host call", async () => {
  for (const args of ["", "   ", "current", "show", "help", "codex", undefined, null]) {
    const before = hostWrites();
    const response = await call({ op:"effort", stream:"st_2", args });
    assert.equal(response.status, 400, String(args));
    assert.equal(hostWrites(), before, "no host effort call for " + JSON.stringify(args));
  }
  // The client sees that refusal as an error, the path useAction turns into error feedback.
  await assert.rejects(rpc({ op:"effort", args:"" }), (e: Error) => !!e.message);
});

await test("bridge: a listed level forwards {streamId, args} exactly as before; a host error still surfaces", async () => {
  for (const args of ["high", "codex high"]) {
    const response = await call({ op:"effort", stream:"st_2", args });
    assert.equal(response.status, 200);
    assert.deepEqual(calls.at(-1), { method:"POST", path:"/session/s/effort", body:{ streamId:"st_2", args } });
  }
  const ok = await rpc({ op:"effort", args:"high" });
  assert.equal(actionFeedback("effort", ok, "high"), null, "host text isn't printed");
  effortReply = () => Response.json({ error:"Effort unavailable for this engine" }, { status:409 });
  await assert.rejects(rpc({ op:"effort", args:"high" }), /Effort unavailable for this engine/);
  effortReply = () => Response.json({ message:"Codex high" });
});

await test("a typed /effort is an ordinary send", async () => {
  const response = await call({ op:"send", text:"/effort high" });
  assert.equal(response.status, 200);
  assert.deepEqual(calls.at(-1), { method:"POST", path:"/session/s/message", body:{ text:"/effort high" } });   // Send queues; steering is only an explicit /steer (#745)
  // Only "/steer " is special: it goes as a keyed send with steer:true. Checked from source, no DOM.
  const source = readFileSync(join(import.meta.dir, "../app/composer.tsx"), "utf8");
  assert.match(source, /const steer = !member && draft\.startsWith\("\/steer "\)/);
  assert.match(source, /if \(steer\) into\.add\(text\.slice\(7\), \[\], undefined, true\)/);
  assert.doesNotMatch(source, /startsWith\("\/effort/);
});

globalThis.fetch = realFetch;

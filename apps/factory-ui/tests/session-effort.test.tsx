// #1134: the four-choice effort menu for supported plain chats, decided by the host's scope.
// Synthetic fixtures only, in the final contract's shape (#727 rev 23): unset, saved, host-started, legacy with
// `current`, 409 agent_session, 400 invalid, 403 non-owner, 404 unknown session or stream.
import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { DropdownMenu as Menu } from "radix-ui";
import { EffortChoices, EffortMenu, EffortSource, effortFor, effortMenuModel, saveChoice, shouldWrite, type Save } from "../app/effort-menu";
import { effortView, notAnAgent, sessionEffortView, unsupportedHost, type EffortView } from "../lib/effort";
import { bridge } from "../lib/bridge";
import { projects } from "../lib/projects";
import type { Detail, Worker } from "../lib/protocol";

async function test(name: string, check: () => void | Promise<void>) {
  await check();
  console.log("PASS", name);
}
const idle: Save = { state: "idle" };
const options = [
  { value: "high", sends: { claude: "high", codex: "high" } },
  { value: "xhigh", sends: { claude: "xhigh", codex: "xhigh" } },
  { value: "max", sends: { claude: "max", codex: "max" } },
  { value: "ultra", sends: { claude: "ultracode", codex: "ultra" } },
];
const session = (value: string | null, source: string, extra: Record<string, unknown> = {}) =>
  ({ scope: "session", value, source, options, lastSent: null, ...extra });
const unset = session(null, "unset");
const saved = session("high", "session");
const legacyCurrent = session(null, "legacy", { current: { claude: "low", codex: "low" } });
const hostSet = session("xhigh", "host");
const agentRaw = { value: "xhigh", default: "xhigh", source: "default", options, lastSent: null };

const menu = (view: EffortView, save: Save = idle) => renderToStaticMarkup(
  <Menu.Root open modal={false}><Menu.Trigger>t</Menu.Trigger>
    <Menu.Content forceMount><EffortChoices model={effortMenuModel(view, save)} choose={() => {}}/></Menu.Content>
  </Menu.Root>);
const view = (raw: unknown) => { const v = sessionEffortView(raw); assert.ok(v, "a session view"); return v!; };

await test("unset plain chat: no checked item, no level on the trigger, no XHigh or (default), no copy", () => {
  const v = view(unset);
  const model = effortMenuModel(v, idle);
  assert.equal(model.trigger, "Reasoning effort");
  assert.deepEqual(model.items.map(i => i.label), ["High", "XHigh", "Max", "Ultra Code"]);
  assert.ok(model.items.every(i => !i.checked && !i.disabled));
  assert.equal(model.detail, undefined);
  assert.equal(model.reason, undefined);
  const markup = menu(v);
  assert.doesNotMatch(markup, /\(default\)/);
  assert.doesNotMatch(markup, /aria-checked="true"/);
  assert.equal(shouldWrite(v, "xhigh"), true, "picking XHigh on an unset chat writes it");
});

await test("saved plain chat: its level is checked; Ultra subtitle from sends; no (default) marker", () => {
  const model = effortMenuModel(view(saved), idle);
  assert.deepEqual(model.items.map(i => i.checked), [true, false, false, false]);
  assert.equal(model.trigger, "Reasoning effort: High");
  assert.equal(model.items[3].hint, "Claude: XHigh + Ultracode orchestration · Codex: Ultra reasoning");
  assert.equal(model.detail, undefined);
  assert.equal(shouldWrite(view(saved), "high"), false, "re-picking the chat's own level doesn't write");
  assert.equal(shouldWrite(view(saved), "max"), true);
});

await test("legacy plain chat: shows what is still sent (current) and asks for a pick; never shown as unset", () => {
  const fromCurrent = effortMenuModel(view(legacyCurrent), idle);
  assert.ok(fromCurrent.items.every(i => !i.checked));
  assert.equal(fromCurrent.trigger, "Reasoning effort: earlier setting");
  assert.equal(fromCurrent.detail, "Uses an earlier setting: Claude Code low · Codex low. Pick a level to replace it.");
  assert.match(menu(view(legacyCurrent)), /Uses an earlier setting: Claude Code low · Codex low\. Pick a level to replace it\./);
  // Only `current` names what is sent; an agent-style `legacy` echo is not read for a chat.
  assert.equal(effortMenuModel(view(session(null, "legacy", { legacy: { shared: "low" } })), idle).detail,
    "Uses an earlier setting. Pick a level to replace it.");
  assert.doesNotMatch(menu(view(legacyCurrent)), /\(default\)/);
  assert.equal(shouldWrite(view(legacyCurrent), "high"), true);
});

await test("host-started plain chat: the host's level is checked like a saved one, no extra copy; re-picking pins it", () => {
  const v = view(hostSet);
  const model = effortMenuModel(v, idle);
  assert.deepEqual(model.items.map(i => i.checked), [false, true, false, false]);
  assert.equal(model.trigger, "Reasoning effort: XHigh");
  assert.equal(model.detail, undefined);
  assert.doesNotMatch(menu(v), /\(default\)/);
  assert.equal(shouldWrite(v, "xhigh"), true);
});

await test("only a host scope \"session\" view is a chat setting; agent views never become one", () => {
  for (const raw of [agentRaw, { scope: "agent" }, { ...unset, scope: undefined }, { scope: "session" }, undefined, null, "x"])
    assert.equal(sessionEffortView(raw), undefined, JSON.stringify(raw));
  const agent = effortView(agentRaw);
  assert.ok(agent.support === "choice" && agent.scope === "agent");
  assert.ok(view(unset).support === "choice" && (view(unset) as { scope: string }).scope === "session");
});

await test("a save is pending, then confirmed only by a session reply with the value; else an error and the old state", async () => {
  const v = view(unset);
  const saving = effortMenuModel(v, { state: "saving", value: "high" });
  assert.equal(saving.trigger, "Reasoning effort, saving High");
  assert.equal(saving.status, "Saving High…");
  assert.ok(saving.items.every(i => i.disabled && !i.checked));

  const sent: unknown[] = [];
  const ok = await saveChoice(v, "high", async body => { sent.push(body); return { effort: view(saved) }; });
  assert.deepEqual(sent, [{ op: "session-effort", value: "high" }], "the session route, from the view's scope");
  assert.deepEqual(ok.save, { state: "saved", value: "high" });
  assert.deepEqual(effortMenuModel(ok.reply!, ok.save).items.map(i => i.checked), [true, false, false, false]);

  // An agent-scoped reply with the same value is not this chat's confirmation, and isn't shown.
  const agentReply = await saveChoice(v, "xhigh", async () => ({ effort: effortView(agentRaw) }));
  assert.equal(agentReply.save.state, "failed");
  assert.equal(agentReply.reply, undefined);
  // A session reply that still isn't the chat's own pick (host-set) isn't a save.
  const notOwn = await saveChoice(view(hostSet), "xhigh", async () => ({ effort: view(hostSet) }));
  assert.equal(notOwn.save.state === "failed" && notOwn.save.message, "XHigh wasn't saved as this chat's level.");
  // A failed request keeps the unset state.
  const failed = await saveChoice(v, "max", async () => undefined);
  assert.equal(failed.save.state, "failed");
  assert.equal(failed.reply, undefined);
  assert.ok(effortMenuModel(v, failed.save).items.every(i => !i.checked));
  assert.match(effortMenuModel(v, failed.save).status ?? "", /^Effort wasn't changed to Max\./);
});

await test("an agent view still saves on the agent route only", async () => {
  const sent: unknown[] = [];
  await saveChoice(effortView(agentRaw), "max", async body => { sent.push(body); return undefined; });
  assert.deepEqual(sent, [{ op: "effort-choice", value: "max" }]);
});

await test("the conversation's view: agent from the directory; else only a host session view; a failed lookup is disabled", () => {
  const worker = { name: "ci-agent", agentId: "s", running: true, paused: false, effort: effortView(agentRaw) } as Worker;
  const detail = (effort?: EffortView) => ({ role: "owner", streams: [], questions: [], approvals: [], choice: null,
    ...(effort ? { effort } : {}) }) as Detail;
  assert.equal((effortFor(worker, detail(view(saved))) as { scope: string }).scope, "agent", "a worker always wins");
  assert.deepEqual(effortFor({ ...worker, effort: undefined }, detail(view(saved))), { support: "none", reason: unsupportedHost, scope: "agent" });
  assert.equal((effortFor(undefined, detail(view(saved))) as { scope: string }).scope, "session");
  // No worker (a failed or missing directory entry) and no host session view: nothing, so disabled.
  assert.equal(effortFor(undefined, detail()), undefined);
  assert.equal(effortFor(undefined, undefined), undefined);
  const disabled = effortMenuModel({ support: "none", reason: notAnAgent }, idle);
  assert.ok(disabled.items.every(i => i.disabled && !i.checked));
  assert.ok(disabled.items.every(i => !i.label.includes("(default)")), "no default claimed for an unknown chat");
});

await test("the trigger through EffortSource: unset has no level, legacy names the earlier setting, no view gives the reason", () => {
  const trigger = (v?: EffortView) => renderToStaticMarkup(
    <EffortSource.Provider value={{ view: v }}><EffortMenu disabled={false} act={async () => undefined}/></EffortSource.Provider>);
  assert.match(trigger(view(unset)), /aria-label="Reasoning effort"/);
  assert.doesNotMatch(trigger(view(unset)), /title=/);
  assert.match(trigger(view(saved)), /aria-label="Reasoning effort: High"/);
  assert.match(trigger(view(legacyCurrent)), /aria-label="Reasoning effort: earlier setting"/);
  // No view: the reason is on the trigger and every item is disabled (as for agents since #736).
  const none = trigger(undefined);
  assert.match(none, /aria-label="Reasoning effort"/);
  assert.match(none, new RegExp('title="' + notAnAgent.replace("'", "&#x27;") + '"'));
  assert.ok(effortMenuModel({ support: "none", reason: notAnAgent }, idle).items.every(i => i.disabled));
});

// Bridge against a fake host. Every call is recorded with method, path and query.
const [project] = projects(JSON.stringify({ Alpha: "/fixtures/alpha" }));
const token = "fixture_token";
type Call = { method: string; path: string; body?: unknown };
type Host = {
  role?: string;
  read?: () => Response;                       // GET /session/s/effort
  write?: (body: Record<string, unknown>) => Response; // POST /session/s/effort
  agents?: () => unknown[] | Response;
};
function host(h: Host, calls: Call[]) {
  return async (url: string, init: RequestInit) => {
    const req = new Request(url, init);
    const u = new URL(req.url);
    const body = req.method === "GET" ? undefined : await req.json().catch(() => undefined);
    calls.push({ method: req.method, path: u.pathname + u.search, ...(body === undefined ? {} : { body }) });
    if (u.pathname === "/session/s") return Response.json({ sessionId: "s", role: h.role ?? "owner", streams: [{ streamId: "st_2" }] });
    if (u.pathname === "/session/s/effort" && req.method === "GET") return h.read?.() ?? Response.json({ effort: unset });
    if (u.pathname === "/session/s/effort" && req.method === "POST")
      return h.write?.(body as Record<string, unknown>) ?? Response.json({ effort: session(String((body as { value?: unknown }).value), "session") });
    if (u.pathname === "/agents") { const a = h.agents?.() ?? []; return a instanceof Response ? a : Response.json(a); }
    if (u.pathname.startsWith("/questions/pending")) return Response.json({ questions: [] });
    if (u.pathname === "/approvals/pending") return Response.json({ approvals: [] });
    if (u.pathname === "/session/s/model") return Response.json({ choice: "auto" });
    return Response.json({ accepted: true });
  };
}
const run = (op: string, extra: Record<string, unknown>, transport: ReturnType<typeof host>) => bridge(new Request("http://127.0.0.1:3410/api/factory", {
  method: "POST",
  headers: { host: "127.0.0.1:3410", origin: "http://127.0.0.1:3410", "x-factory": "1", "content-type": "application/json" },
  body: JSON.stringify({ project: project.id, session: "s", op, ...extra }),
}), () => { throw new Error("no socket"); }, async () => ({ base: "http://127.0.0.1:1234", token }), () => [project], transport);
const json = async (r: Response) => ({ status: r.status, body: await r.json() as Record<string, unknown> });

await test("bridge detail: the owner's read returns a session view only when the host says scope session", async () => {
  const calls: Call[] = [];
  const r = await json(await run("detail", {}, host({ read: () => Response.json({ effort: saved }) }, calls)));
  assert.equal(r.status, 200);
  assert.ok(calls.some(c => c.method === "GET" && c.path === "/session/s/effort?stream=main"));
  const eff = r.body.effort as EffortView;
  assert.ok(eff.support === "choice" && eff.scope === "session" && eff.value === "high" && eff.source === "session");
  // An agent's session (409 agent_session), denied, unknown (404, also an older host without the route) and
  // failed reads, and any body that isn't a scope "session" view: no effort, detail still works.
  for (const read of [
    () => Response.json({ code: "agent_session", agent: "ci-agent" }, { status: 409 }),
    () => new Response(null, { status: 403 }),
    () => new Response("not found", { status: 404 }),
    () => new Response("", { status: 405 }),
    () => Response.json({ error: "boom" }, { status: 500 }),
    () => Response.json({ effort: { scope: "agent" } }),
    () => Response.json({ effort: agentRaw }),
  ]) {
    const d = await json(await run("detail", {}, host({ read }, [])));
    assert.equal(d.status, 200);
    assert.equal(d.body.effort, undefined);
  }
  // Non-owners never read it.
  const viewer: Call[] = [];
  const v = await json(await run("detail", {}, host({ role: "viewer" }, viewer)));
  assert.equal(v.body.effort, undefined);
  assert.ok(!viewer.some(c => c.path.startsWith("/session/s/effort")));
});

await test("bridge session-effort: allowlist before any host call; then exactly one POST {streamId, value}, no agent route", async () => {
  for (const bad of ["medium", "low", "", "default", "unset", "codex max", 3, null]) {
    const calls: Call[] = [];
    assert.equal((await run("session-effort", { value: bad }, host({}, calls))).status, 400, JSON.stringify(bad));
    assert.equal(calls.length, 0, "no host call for " + JSON.stringify(bad));
  }
  const calls: Call[] = [];
  const r = await json(await run("session-effort", { value: "high" }, host({}, calls)));
  assert.equal(r.status, 200);
  assert.deepEqual(calls, [
    { method: "GET", path: "/session/s" },
    { method: "POST", path: "/session/s/effort", body: { streamId: "main", value: "high" } },
  ]);
  const eff = r.body.effort as EffortView;
  assert.ok(eff.support === "choice" && eff.scope === "session" && eff.value === "high");
  // A branch stream is passed through.
  const branch: Call[] = [];
  await run("session-effort", { value: "max", stream: "st_2" }, host({}, branch));
  assert.deepEqual(branch.at(-1)?.body, { streamId: "st_2", value: "max" });
});

await test("bridge: no fallback between the session and agent routes, in either direction", async () => {
  // An agent's session refused on the session route: 409, and nothing on /agents.
  const refused: Call[] = [];
  const r0 = await run("session-effort", { value: "high" },
    host({ write: () => Response.json({ code: "agent_session", agent: "ci-agent" }, { status: 409 }) }, refused));
  assert.equal(r0.status, 409);
  assert.match(await r0.text(), /belongs to an agent/);
  assert.ok(!refused.some(c => c.path.startsWith("/agents")), "no agent route after a session refusal");
  // A failed directory lookup (500) on the agent route: an error, never the session route.
  const broken: Call[] = [];
  const rb = await run("effort-choice", { value: "high" }, host({ agents: () => Response.json({ error: "down" }, { status: 500 }) }, broken));
  assert.ok(rb.status >= 400);
  assert.ok(!broken.some(c => c.path.startsWith("/session/s/effort")), "no session route after a failed directory lookup");
  // A failed agent lookup (no such agent in the directory) on the agent route: refused, never the session route.
  const missing: Call[] = [];
  const r1 = await run("effort-choice", { value: "high" }, host({ agents: () => [] }, missing));
  assert.equal(r1.status, 409);
  assert.ok(!missing.some(c => c.path.startsWith("/session/s/effort")), "no session route after an agent lookup fails");
  // A failed agent save (404) likewise.
  const gone: Call[] = [];
  const agentHost = host({ agents: () => [{ name: "ci-agent", agentId: "s", running: true, paused: false, effort: agentRaw }] }, gone);
  const r2 = await run("effort-choice", { value: "high" }, async (url: string, init: RequestInit) =>
    new URL(url).pathname === "/agents/ci-agent/effort" ? (gone.push({ method: "PATCH", path: "/agents/ci-agent/effort" }),
      Response.json({ code: "agent_not_found" }, { status: 404 })) : agentHost(url, init));
  assert.equal(r2.status, 404);
  assert.ok(!gone.some(c => c.path.startsWith("/session/s/effort")), "no session route after an agent save fails");
});

await test("bridge session-effort: replies that aren't a session view, old hosts, non-owners and invalid host answers", async () => {
  // An older host answering the POST with only a message: not a confirmation.
  const old = await run("session-effort", { value: "high" }, host({ write: () => Response.json({ message: "Claude high · Codex high" }) }, []));
  assert.equal(old.status, 502);
  // An agent-scoped body on the session route is not a session confirmation either.
  assert.equal((await run("session-effort", { value: "high" }, host({ write: () => Response.json({ effort: agentRaw }) }, []))).status, 502);
  // Unknown session or stream (404): passed on as 404, no retry anywhere.
  const gone: Call[] = [];
  const none = await run("session-effort", { value: "high" }, host({ write: () => new Response("", { status: 404 }) }, gone));
  assert.equal(none.status, 404);
  assert.equal(gone.filter(c => c.method === "POST").length, 1);
  assert.ok(!gone.some(c => c.path.startsWith("/agents")));
  // Host 400 invalid.
  const inv = await run("session-effort", { value: "high" }, host({ write: () => Response.json({ code: "invalid" }, { status: 400 }) }, []));
  assert.equal(inv.status, 400);
  // Non-owner: refused before the POST.
  for (const role of ["viewer", "driver"]) {
    const calls: Call[] = [];
    assert.equal((await run("session-effort", { value: "high" }, host({ role }, calls))).status, 403, role);
    assert.ok(!calls.some(c => c.method === "POST"));
  }
});

await test("the old effort op is unchanged: {streamId, args} forwarded as before", async () => {
  const calls: Call[] = [];
  assert.equal((await run("effort", { args: "high" }, host({}, calls))).status, 200);
  assert.deepEqual(calls.at(-1), { method: "POST", path: "/session/s/effort", body: { streamId: "main", args: "high" } });
});

import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import { DropdownMenu as Menu } from "radix-ui";
import { isValidElement, type ReactElement, type ReactNode } from "react";
import { EffortChoices, effortMenuModel, saveChoice, shouldWrite, type Save } from "../app/effort-menu";
import { choices, effortView, notAnAgent, notRunning, unsupportedHost, type EffortView } from "../lib/effort";
import { bridge } from "../lib/bridge";
import { projects } from "../lib/projects";

async function test(name: string, check: () => void | Promise<void>) {
  await check();
  console.log("PASS", name);
}
const idle: Save = { state: "idle" };
const ultraLine = "Claude: XHigh + Ultracode orchestration · Codex: Ultra reasoning";

// Synthetic host payloads in the #727 rev 6 shape (GET /agents `effort`, also the PATCH 200 body).
const options = [
  { value: "high", sends: { claude: "high", codex: "high" } },
  { value: "xhigh", sends: { claude: "xhigh", codex: "xhigh" } },
  { value: "max", sends: { claude: "max", codex: "max" } },
  { value: "ultra", sends: { claude: "ultracode", codex: "ultra" } },
];
const effort = (value: string, extra: Record<string, unknown> = {}) =>
  ({ value, default: "xhigh", source: "agent", options, lastSent: null, ...extra });
// backend-lead's fixtures for #437:
// 1. ultra on Claude → --effort ultracode; ultra on Codex with ultra advertised → "ultra".
const ultraClaude = effort("ultra", { lastSent: { at: "2026-12-14T00:00:00Z", provider: "claude", requested: "ultra", sent: "ultracode" } });
const ultraCodex = effort("ultra", { lastSent: { at: "2026-12-14T00:01:00Z", provider: "codex", requested: "ultra", sent: "ultra" } });
// 2. Legacy {shared:"low", codex:"none"} → xhigh, source legacy, echoed, sends xhigh on both.
const legacy = effort("xhigh", { source: "legacy", legacy: { shared: "low", codex: "none" } });
// 3. ultra on a Codex model offering [high, xhigh] → effort_unsupported, selection still ultra.
const unsupportedTurn = effort("ultra", { lastSent: { at: "2026-12-14T00:02:00Z", provider: "codex", requested: "ultra",
  sent: null, reason: "codex model fixture-mini offers high, xhigh" } });
// (4. PATCH "medium" → 400 invalid: in the bridge tests below.)
const byDefault = effort("xhigh", { source: "default" });
// The per-provider #434 shape has no `options`: that host can't store one choice.
const perProvider = { settings: { claude: "low" }, claude: "low", codex: null, source: "own", lastSent: null };

// The open menu, rendered without a portal so the radio items are in the markup.
const menu = (view: EffortView, save: Save = idle, locked = false) => renderToStaticMarkup(
  <Menu.Root open modal={false}><Menu.Trigger>t</Menu.Trigger>
    <Menu.Content forceMount><EffortChoices model={effortMenuModel(view, save, locked)} choose={() => {}}/></Menu.Content>
  </Menu.Root>);
// Each radio item, from its opening tag to the next item (or the end of the group).
const radios = (markup: string) => markup.split(/(?=<[a-z]+[^>]*role="menuitemradio")/).slice(1)
  .map(part => part.split(/<\/div><\/div>|role="separator"|role="status"/)[0]);
const tag = (item: string) => item.match(/^<[^>]*>/)![0];
const label = (item: string) => item.match(/<span>([^<]+)<\/span>/)![1];
const checked = (item: string) => /aria-checked="true"/.test(tag(item));
const disabled = (item: string) => /data-disabled=""/.test(tag(item));

await test("only the four options are offered, in order, with XHigh marked as default", () => {
  const extra = effort("max", { options: [...options, { value: "low", sends: {} }, { value: "minimal", sends: {} }] });
  for (const raw of [byDefault, ultraClaude, legacy, extra, undefined, perProvider]) {
    assert.deepEqual(radios(menu(effortView(raw))).map(label), ["High", "XHigh (default)", "Max", "Ultra Code"]);
  }
  const view = effortView(byDefault);
  assert.deepEqual(radios(menu(view)).map(checked), [false, true, false, false]);
  assert.equal(effortMenuModel(view, idle).trigger, "Reasoning effort: XHigh (default)");
  assert.doesNotMatch(menu(view), /Show current effort/);
  // The marker follows the host's Factory default.
  assert.deepEqual(effortMenuModel(effortView(effort("max", { default: "max" })), idle).items.map(i => i.label),
    ["High", "XHigh", "Max (default)", "Ultra Code"]);
});

await test("switching provider preserves the selected value", () => {
  const onClaude = effortView(ultraClaude), onCodex = effortView(ultraCodex);
  for (const view of [onClaude, onCodex]) {
    assert.deepEqual(radios(menu(view)).map(checked), [false, false, false, true]);
    assert.equal(effortMenuModel(view, idle).trigger, "Reasoning effort: Ultra Code");
  }
  assert.equal(effortMenuModel(onClaude, idle).lastTurn, "Last turn: Claude Code sent ultracode");
  assert.equal(effortMenuModel(onCodex, idle).lastTurn, "Last turn: Codex sent ultra");
});

await test("Ultra Code's subtitle comes from sends, and only for that exact shape", () => {
  const items = effortMenuModel(effortView(ultraClaude), idle).items;
  assert.deepEqual(items.map(i => i.hint), [undefined, undefined, undefined, ultraLine]);
  assert.ok(items.every(i => !i.disabled), "no support-based disabling");
  assert.match(menu(effortView(ultraClaude)), /Ultracode orchestration/);
  const other = effort("ultra", { options: [...options.slice(0, 3), { value: "ultra", sends: { claude: "max", codex: "ultra" } }] });
  assert.equal(effortMenuModel(effortView(other), idle).items[3].hint, "Claude Code runs Max");
  const same = effort("ultra", { options: [...options.slice(0, 3), { value: "ultra", sends: { claude: "ultra", codex: "ultra" } }] });
  assert.equal(effortMenuModel(effortView(same), idle).items[3].hint, undefined);
  assert.doesNotMatch(menu(effortView(ultraClaude)), /doesn(&#x27;|')t support/);
});

await test("a refused turn keeps the selection and says why", () => {
  const view = effortView(unsupportedTurn);
  const model = effortMenuModel(view, idle);
  assert.deepEqual(model.items.map(i => i.checked), [false, false, false, true]);
  assert.equal(model.lastTurn, "Last turn on Codex couldn't use Ultra Code: codex model fixture-mini offers high, xhigh");
  assert.ok(model.items.every(i => !i.disabled));
  assert.equal(effortMenuModel(effortView(effort("max", { lastSent: { provider: "claude", requested: "max", sent: null } })), idle).lastTurn,
    "Last turn on Claude Code couldn't use Max.");
});

await test("a legacy setting shows XHigh checked with a note, and nothing is written", () => {
  const view = effortView(legacy);
  const model = effortMenuModel(view, idle);
  assert.deepEqual(model.items.map(i => i.checked), [false, true, false, false]);
  assert.equal(model.trigger, "Reasoning effort: XHigh");
  assert.equal(model.detail, "Earlier per-engine settings aren't used: Shared low · Codex none.");
  assert.match(menu(view), /Earlier per-engine settings aren(&#x27;|')t used/);
  assert.equal(effortMenuModel(effortView(effort("xhigh", { source: "legacy" })), idle).detail, "Earlier per-engine settings aren't used.");
  // Rendering never calls act: there is no write path outside a pick.
});

await test("a host without options disables every option with the reason", () => {
  for (const [view, reason] of [[effortView(undefined), unsupportedHost], [effortView(perProvider), unsupportedHost],
    [effortView({ value: "xhigh" }), unsupportedHost], [effortView(byDefault, false), notAnAgent]] as const) {
    const markup = menu(view);
    const items = radios(markup);
    assert.equal(items.length, 4);
    assert.ok(items.every(disabled));
    assert.ok(items.every(i => !checked(i)));
    assert.ok(markup.includes(reason.replace("'", "&#x27;")));
  }
});

await test("a save is pending, then confirmed by the host or reverted with an error", async () => {
  const view = effortView(byDefault);
  const saving = effortMenuModel(view, { state: "saving", value: "max" });
  assert.equal(saving.trigger, "Reasoning effort: XHigh (default), saving Max");
  assert.equal(saving.status, "Saving Max…");
  assert.ok(saving.items.every(i => i.disabled));
  assert.deepEqual(saving.items.map(i => i.checked), [false, true, false, false]);
  assert.match(menu(view, { state: "saving", value: "max" }), /aria-busy="true"/);

  const sent: unknown[] = [];
  const confirmed = await saveChoice(view, "max", async body => { sent.push(body); return { effort: effortView(effort("max")) }; });
  assert.deepEqual(sent, [{ op: "effort-choice", value: "max" }]);
  assert.deepEqual(confirmed.save, { state: "saved", value: "max" });
  assert.equal(effortMenuModel(confirmed.reply!, confirmed.save).status, "Saved: Max. Applies from the next turn.");
  assert.deepEqual(effortMenuModel(confirmed.reply!, confirmed.save).items.map(i => i.checked), [false, false, true, false]);

  const kept = await saveChoice(view, "max", async () => ({ effort: effortView(byDefault) }));
  const after = effortMenuModel(kept.reply!, kept.save);
  assert.equal(after.status, "Effort wasn't changed to Max. It stays XHigh.");
  assert.deepEqual(after.items.map(i => i.checked), [false, true, false, false]);

  const failed = await saveChoice(view, "ultra", async () => undefined);
  assert.equal(failed.reply, undefined);
  assert.equal(effortMenuModel(view, failed.save).status,
    "Effort wasn't changed to Ultra Code. It stays XHigh. The host's message is shown above the composer.");
  assert.deepEqual(effortMenuModel(view, failed.save).items.map(i => i.checked), [false, true, false, false]);
});

await test("re-picking the checked level writes for a legacy or default agent, never for its own choice", async () => {
  assert.equal(shouldWrite(effortView(legacy), "xhigh"), true);
  assert.equal(shouldWrite(effortView(byDefault), "xhigh"), true);
  assert.equal(shouldWrite(effortView(effort("xhigh")), "xhigh"), false);
  assert.equal(shouldWrite(effortView(effort("xhigh")), "max"), true);
  assert.equal(shouldWrite(effortView(undefined), "xhigh"), false);

  // Every item, the checked one included, saves from its own onSelect (Radix's onValueChange skips it).
  const picked: string[] = [];
  const items: ReactElement<{ value: string; onSelect: (e: { preventDefault(): void }) => void }>[] = [];
  const walk = (node: ReactNode) => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!isValidElement(node)) return;
    const props = node.props as { value?: unknown; onSelect?: unknown; children?: ReactNode };
    if (typeof props.onSelect === "function" && typeof props.value === "string") items.push(node as never);
    walk(props.children);
  };
  walk(EffortChoices({ model: effortMenuModel(effortView(legacy), idle), choose: v => picked.push(v) }));
  assert.deepEqual(items.map(i => i.props.value), ["high", "xhigh", "max", "ultra"]);
  let kept = 0;
  items[1].props.onSelect({ preventDefault: () => { kept++; } });
  assert.deepEqual(picked, ["xhigh"], "the checked XHigh item still picks");
  assert.equal(kept, 1, "the menu stays open for the result");

  // legacy → pick XHigh → PATCH {value:"xhigh"} → source agent, and the note goes.
  const sent: unknown[] = [];
  const pinned = await saveChoice(effortView(legacy), "xhigh", async body => { sent.push(body); return { effort: effortView(effort("xhigh")) }; });
  assert.deepEqual(sent, [{ op: "effort-choice", value: "xhigh" }]);
  assert.deepEqual(pinned.save, { state: "saved", value: "xhigh" });
  const after = effortMenuModel(pinned.reply!, pinned.save);
  assert.equal(after.detail, undefined, "legacy note cleared");
  assert.equal(after.status, "Saved: XHigh. Applies from the next turn.");
  // A host that answers but still reports legacy didn't store it.
  const notPinned = await saveChoice(effortView(legacy), "xhigh", async () => ({ effort: effortView(legacy) }));
  assert.equal(notPinned.save.state === "failed" && notPinned.save.message, "XHigh wasn't saved as this agent's level.");
  assert.match(effortMenuModel(notPinned.reply!, notPinned.save).detail ?? "", /Earlier per-engine settings/);
});

await test("a locked composer disables the options", () => {
  assert.ok(effortMenuModel(effortView(byDefault), idle, true).items.every(i => i.disabled));
});

// Bridge op against a synthetic #727 host.
const [project] = projects(JSON.stringify({ Alpha: "/fixtures/alpha" }));
const token = "fixture_token";
type Call = { method: string; path: string; body?: unknown };
function host(state: { effort: unknown; patch?: (value: unknown) => Response; listed?: () => unknown[] }, calls: Call[]) {
  return async (url: string, init: RequestInit) => {
    const req = new Request(url, init);
    const path = new URL(req.url).pathname;
    const body = req.method === "GET" ? undefined : await req.json().catch(() => undefined);
    calls.push({ method: req.method, path, body });
    if (path === "/agents") return Response.json(state.listed?.() ?? [{ name: "ci-agent", agentId: "s", running: true, paused: false, effort: state.effort }]);
    if (path === "/session/s") return Response.json({ sessionId: "s", role: "owner", streams: [] });
    if (path === "/agents/ci-agent/effort" && req.method === "PATCH") {
      const value = (body as { value?: unknown })?.value;
      if (state.patch) return state.patch(value);
      if (!choices.includes(value as never)) return Response.json({ code: "invalid" }, { status: 400 });
      state.effort = effort(String(value));
      // The #727 host (4c161ab setAgentEffort) wraps the view.
      return Response.json({ effort: state.effort });
    }
    return Response.json({ accepted: true });
  };
}
const run = (value: unknown, transport: ReturnType<typeof host>) => bridge(new Request("http://127.0.0.1:3410/api/factory", {
  method: "POST",
  headers: { host: "127.0.0.1:3410", origin: "http://127.0.0.1:3410", "x-factory": "1", "content-type": "application/json" },
  body: JSON.stringify({ project: project.id, session: "s", op: "effort-choice", value }),
}), () => { throw new Error("no socket"); }, async () => ({ base: "http://127.0.0.1:1234", token }), () => [project], transport);
const writes = (calls: Call[]) => calls.filter(c => c.method !== "GET").length;

await test("bridge effort-choice: only the four values, PATCH {value}, and the reply is the host's view", async () => {
  const state = { effort: legacy as unknown }, calls: Call[] = [];
  const transport = host(state, calls);
  for (const bad of ["medium", "low", "", "minimal", "codex max", "default", 3, null]) {
    const before = calls.length;
    assert.equal((await run(bad, transport)).status, 400, String(bad));
    assert.equal(calls.length, before, "no host call at all for " + JSON.stringify(bad));
  }
  const reads = calls.filter(c => c.path === "/agents").length;
  const response = await run("ultra", transport);
  assert.equal(response.status, 200);
  assert.deepEqual(calls.filter(c => c.method !== "GET"), [{ method: "PATCH", path: "/agents/ci-agent/effort", body: { value: "ultra" } }]);
  assert.equal(calls.filter(c => c.path === "/agents").length, reads + 1, "one read before the PATCH; the wrapped reply is the view");
  assert.ok(!calls.some(c => c.path.endsWith("/session/s/effort")), "no per-provider fallback");
  const { effort: view } = await response.json() as { effort: EffortView };
  assert.equal(view.support === "choice" && view.value, "ultra");
  assert.equal(view.support === "choice" && view.options[3].subtitle, ultraLine);
  assert.ok(!JSON.stringify(view).includes(token));
});

await test("bridge effort-choice: pinning XHigh on a legacy agent PATCHes it and returns source agent", async () => {
  const state = { effort: legacy as unknown }, calls: Call[] = [];
  const response = await run("xhigh", host(state, calls));
  assert.equal(response.status, 200);
  assert.deepEqual(calls.filter(c => c.method !== "GET"), [{ method: "PATCH", path: "/agents/ci-agent/effort", body: { value: "xhigh" } }]);
  const { effort: view } = await response.json() as { effort: EffortView };
  assert.ok(view.support === "choice" && view.value === "xhigh" && view.source === "agent" && !view.legacy);
});

await test("bridge effort-choice: host 400 invalid and 404 agent_not_found become plain messages", async () => {
  const calls: Call[] = [];
  const invalid = host({ effort: byDefault, patch: () => Response.json({ code: "invalid" }, { status: 400 }) }, calls);
  const refused = await run("max", invalid);
  assert.equal(refused.status, 400);
  assert.match(await refused.text(), /Choose High, XHigh, Max or Ultra Code/);
  const gone = host({ effort: byDefault, patch: () => Response.json({ code: "agent_not_found" }, { status: 404 }) }, calls);
  const missing = await run("max", gone);
  assert.equal(missing.status, 404);
  assert.match(await missing.text(), /no longer on the host/);
});

await test("bridge effort-choice: a reply without the full view is confirmed by re-reading the directory", async () => {
  const state = { effort: byDefault as unknown, patch: (value: unknown) => {
    state.effort = effort(String(value));
    return Response.json({ effort: { value, source: "agent" } });   // a host that returns only the selection
  } }, calls: Call[] = [];
  const response = await run("max", host(state, calls));
  assert.equal(response.status, 200);
  const { effort: view } = await response.json() as { effort: EffortView };
  assert.ok(view.support === "choice" && view.value === "max" && view.source === "agent");
  assert.equal(calls.filter(c => c.path === "/agents").length, 2, "re-read after the PATCH");
});

await test("loaded:false: no level shown as the agent's, options disabled with when it can change", async () => {
  const idleRaw = effort("xhigh", { source: "default", loaded: false });
  const view = effortView(idleRaw);
  const model = effortMenuModel(view, idle);
  assert.equal(model.trigger, "Reasoning effort", "no value or (default) on the trigger");
  assert.equal(model.reason, notRunning);
  assert.ok(model.items.every(i => i.disabled && !i.checked));
  const markup = menu(view);
  assert.ok(radios(markup).every(disabled));
  assert.ok(markup.includes(notRunning));
  // The bridge refuses before any PATCH.
  const calls: Call[] = [];
  const refused = await run("max", host({ effort: idleRaw }, calls));
  assert.equal(refused.status, 409);
  assert.match(await refused.text(), /once this agent is running/);
  assert.equal(writes(calls), 0);
  // A PATCH that 404s because the agent went idle meanwhile doesn't claim the agent is gone.
  let patched = false;
  const raced = host({ effort: byDefault, listed: () => [{ name: "ci-agent", agentId: "s", running: false, paused: false,
    effort: patched ? idleRaw : byDefault }],
    patch: () => { patched = true; return Response.json({ code: "agent_not_found" }, { status: 404 }); } }, []);
  const idleNow = await run("max", raced);
  assert.equal(idleNow.status, 409);
  const text = await idleNow.text();
  assert.match(text, /once this agent is running/);
  assert.doesNotMatch(text, /no longer on the host/);
});

await test("bridge effort-choice: a host without options refuses with the reason and writes nothing", async () => {
  for (const raw of [undefined, perProvider]) {
    const calls: Call[] = [];
    const response = await run("high", host({ effort: raw }, calls));
    assert.equal(response.status, 409);
    assert.match(await response.text(), /support effort settings yet/);
    assert.equal(writes(calls), 0);
  }
});

// Task 168 in happy-dom: the real Composer's Model picker names real models. Every entry and the closed pill show
// the model's name, each entry's description its exact ID and engine, and Auto what it runs on this host. An older
// host that sends only `choice` still gets names for its five values. Choosing an entry sends its value.
// Out of scope: appearance (checked in a browser). Synthetic fixtures only.
import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register();
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { default: assert } = await import("node:assert/strict");
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { default: Composer } = await import("../app/composer");
const { UIProvider } = await import("../app/ui");
const { autoChoice, modelMenu } = await import("../lib/model-menu");
type Options = import("../lib/protocol").ModelOption[];
type Steps = import("../lib/protocol").AutoStep[];

async function test(name: string, check: () => Promise<void>) {
  await check();
  console.log("PASS", name);
}
const settle = (ms = 40) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
async function press(target: Element, key: string) {
  await act(async () => { target.dispatchEvent(new KeyboardEvent("keydown", { key, code: key, bubbles: true, cancelable: true })); });
  await settle();
}
async function mount(model: string, models?: Options, auto?: Steps) {
  const calls: Record<string, unknown>[] = [];
  const act_ = Object.assign(async (params: Record<string, unknown>) => {
    if (params.op === "queued") return { inputs: [] };
    calls.push(params);
    return { choice: params.choice };
  }, { scope: { project: "p1", session: "s-" + model, stream: "main" } });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<UIProvider><Composer target="agent" act={act_} busy={false} disabled={false} owner
    canChat reason="" model={model} models={models} auto={auto} stop={() => {}} running={false} attach={null}/></UIProvider>));
  await settle();
  const trigger = host.querySelector<HTMLButtonElement>('button[aria-label="Model"]')!;
  return {
    calls, trigger, pill: () => trigger.textContent ?? "",
    async open() {
      trigger.focus();
      await press(trigger, "Enter");
      const menu = document.querySelector<HTMLElement>('[role="menu"][aria-label="Model"]');
      assert.ok(menu, "the Model menu opens");
      return [...menu.querySelectorAll<HTMLElement>('[role="menuitem"]')].map(item => ({
        text: [...item.querySelector("span")!.childNodes].map(n => n.textContent).join(" | "),
        current: item.getAttribute("aria-current") === "true", item,
      }));
    },
    async unmount() { await act(async () => root.unmount()); host.remove(); },
  };
}

// What a host on this machine reports after task 173 (Claude Code 2.1.357, Codex 0.177.3), trimmed.
const hostModels: Options = [
  { value: "auto", name: "Auto" },
  { value: "claude-opus-5-6", name: "Claude Opus 5.6", provider: "claude", id: "claude-opus-5-6" },
  { value: "claude-fable-5-2", name: "Claude Fable 5.2", provider: "claude", id: "claude-fable-5-2" },
  { value: "claude-sonnet-5-6", name: "Claude Sonnet 5.6", provider: "claude", id: "claude-sonnet-5-6" },
  { value: "claude-haiku-5-5", name: "Claude Haiku 5.5", provider: "claude", id: "claude-haiku-5-5" },
  { value: "opus", name: "Claude Opus 5.5", provider: "claude", id: "claude-opus-5-5" },
  { value: "astra-6.3", name: "GPT-6.3-Astra", provider: "codex", id: "gpt-6.3-astra" },
  { value: "sol-6.2", name: "GPT-6.2-Sol", provider: "codex", id: "gpt-6.2-sol" },
];
const hostAuto: Steps = [{ provider: "claude", id: "claude-opus-5-5", name: "Claude Opus 5.5" }, { provider: "codex", id: "gpt-6.2-astra", name: "GPT-6.2-Astra" }];

await test("a host's list: each entry names the model with its ID and engine, Auto names what it runs, the pill names the choice", async () => {
  const view = await mount("opus", hostModels, hostAuto);
  assert.equal(view.pill(), "Claude Opus 5.5");
  const items = await view.open();
  console.log("  rendered menu:\n" + items.map(i => "    " + (i.current ? "✓ " : "  ") + i.text).join("\n"));
  assert.deepEqual(items.map(i => i.text), [
    "Auto · Claude Opus 5.5 | Runs Claude Opus 5.5 (claude-opus-5-5), or GPT-6.2-Astra (gpt-6.2-astra) when Claude Code has no capacity.",
    "Claude Opus 5.6 | claude-opus-5-6 · Claude Code",
    "Claude Fable 5.2 | claude-fable-5-2 · Claude Code",
    "Claude Sonnet 5.6 | claude-sonnet-5-6 · Claude Code",
    "Claude Haiku 5.5 | claude-haiku-5-5 · Claude Code",
    "Claude Opus 5.5 | claude-opus-5-5 · Claude Code",
    "GPT-6.3-Astra | gpt-6.3-astra · Codex",
    "GPT-6.2-Sol | gpt-6.2-sol · Codex",
  ]);
  assert.deepEqual(items.filter(i => i.current).map(i => i.text.split(" | ")[0]), ["Claude Opus 5.5"]);
  assert.ok(items.every(i => !/^(opus|auto|astra-6\.\d|sol-6\.2)\b/.test(i.text)), "no bare alias is shown");
  // Choosing Claude Opus 5.6 sends its value.
  await press(items[1]!.item, "Enter");
  assert.deepEqual(view.calls.filter(c => c.op === "model"), [{ op: "model", choice: "claude-opus-5-6" }]);
  await view.unmount();
});

await test("Auto as the choice: the pill says what it runs here; a one-engine host and an engine default say so", async () => {
  const view = await mount("auto", hostModels, hostAuto);
  assert.equal(view.pill(), "Auto · Claude Opus 5.5");
  await view.unmount();
  assert.deepEqual(autoChoice([{ provider: "claude", id: "claude-opus-5-6", name: "Claude Opus 5.6", engineDefault: true }]),
    { label: "Auto · Claude Opus 5.6", description: "Runs Claude Opus 5.6 (claude-opus-5-6), Claude Code's default on this host." });
  assert.deepEqual(autoChoice([{ provider: "codex", name: "Codex's default model", engineDefault: true }]),
    { label: "Auto · Codex's default model", description: "Runs Codex's default model on this host." });
});

await test("an older host (choice only): its five values are named, Auto says only that it routes", async () => {
  const view = await mount("opus");
  assert.equal(view.pill(), "Claude Opus 5.5");
  const items = await view.open();
  console.log("  rendered menu (older host):\n" + items.map(i => "    " + (i.current ? "✓ " : "  ") + i.text).join("\n"));
  assert.deepEqual(items.map(i => i.text), [
    "Auto | This host's routing and fallbacks.",
    "GPT-6.3-Astra | gpt-6.3-astra · Codex",
    "GPT-6.2-Astra | gpt-6.2-astra · Codex",
    "GPT-6.2-Sol | gpt-6.2-sol · Codex",
    "Claude Opus 5.5 | claude-opus-5-5 · Claude Code",
  ]);
  await press(items[0]!.item, "Escape");
  await view.unmount();
  // A value no list names still shows as the current choice rather than vanishing.
  assert.deepEqual(modelMenu("claude-sonnet-5-5").at(-1), { value: "claude-sonnet-5-5", label: "claude-sonnet-5-5", description: "" });
});

await GlobalRegistrator.unregister();

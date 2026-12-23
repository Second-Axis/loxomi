// #2700 in happy-dom: the hosted page's own ceiling. The hosted bundle swaps lib/transport for the relay shim, whose
// attachmentCeiling is the relay's 20 MiB budget (board-ui #2703). Here lib/transport is replaced the same way, and
// the bridge declares the host's unclamped 25 MiB, as a connector still running a bridge from before the clamp
// would: the composer still offers and enforces 20 MiB. Registers happy-dom's globals for this file only.
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { mock } from "bun:test";

const real = await import("../lib/transport");
mock.module("../lib/transport", () => ({ ...real, attachmentCeiling: 20 * 1024 * 1024 }));
GlobalRegistrator.register();
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { default: assert } = await import("node:assert/strict");
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { default: Composer } = await import("../app/composer");
const { UIProvider } = await import("../app/ui");
const { setChatScope } = await import("../lib/chat-memory");
const { attachmentCeiling } = await import("../lib/transport");
const MiB = 1024 * 1024;
const stale = { files: true as const, maxFiles: 10, maxFileBytes: 10 * MiB, maxTotalBytes: 25 * MiB, images: { max: 4, maxBytes: 5 * MiB } };

async function test(name: string, check: () => Promise<void>) {
  await check();
  console.log("PASS", name);
}
const settle = (ms = 30) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
const sent: Record<string, unknown>[] = [];
async function mount(session: string) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const act_ = Object.assign(async (params: Record<string, unknown>) => {
    if (params.op === "queued") return { inputs: [] };
    sent.push(params);
    return { accepted: true, requestKey: params.requestKey, pickup: "keyed" };
  }, { scope: { project: "p1", session, stream: "main" } });
  await act(async () => root.render(<UIProvider><Composer target="agent" act={act_} busy={false} disabled={false} owner canChat reason=""
    model="auto" stop={() => {}} running={false} attach={stale}/></UIProvider>));
  await settle();
  return { host, async unmount() { await act(async () => root.unmount()); host.remove(); } };
}
const list = (files: File[]) => { const t = new DataTransfer(); for (const f of files) t.items.add(f); return t.files; };
const bin = (name: string, n: number) => new File([new Uint8Array(n)], name);
async function pick(host: HTMLElement, files: File[]) {
  const input = host.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(input, "files", { configurable: true, value: list(files) });
  await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
  await settle();
}
async function typeAndEnter(host: HTMLElement, text: string) {
  const textarea = host.querySelector("textarea")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, text);
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await settle();
  await act(async () => { textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
  await settle(60);
}

setChatScope("owner||p1|relay-budget");

await test("hosted ceiling vs a bridge declaring 25 MiB: the drop hint offers 20 MiB per message", async () => {
  assert.equal(attachmentCeiling, 20 * MiB, "the hosted transport's ceiling");
  const view = await mount("rb1");
  const drag = (type: string) => {
    const e = new Event(type, { bubbles: true, cancelable: true }) as Event & { dataTransfer: unknown };
    Object.defineProperty(e, "dataTransfer", { value: { types: ["Files"], files: list([]), dropEffect: "" } });
    return e;
  };
  await act(async () => { window.dispatchEvent(drag("dragenter")); });
  await settle();
  assert.equal(view.host.querySelector(".dropOverlay small")?.textContent, "Any file type, up to 10 files of 10 MiB each, 20 MiB per message");
  await act(async () => { window.dispatchEvent(drag("dragleave")); });
  await view.unmount();
});

await test("hosted ceiling: one byte over 20 MiB is refused on its chip and nothing is sent; at 20 MiB it sends", async () => {
  const view = await mount("rb2");
  await pick(view.host, [bin("a.bin", 10 * MiB), bin("b.bin", 10 * MiB), bin("c.bin", 1)]);
  const remove = view.host.querySelector<HTMLButtonElement>('[aria-label="Remove c.bin"]')!;
  assert.equal(document.getElementById(remove.getAttribute("aria-describedby")!)?.textContent, "c.bin: over the 20 MiB limit per message.");
  assert.equal(view.host.querySelectorAll('[id^="chipError_"]').length, 1, "only the file that crosses the budget");
  await typeAndEnter(view.host, "too much");
  assert.equal(sent.length, 0, "nothing sent");
  assert.equal(view.host.querySelector('[role="alert"]')?.textContent, "Remove the attachments marked above, then send.");
  await act(async () => remove.click());
  await settle();
  await typeAndEnter(view.host, "exactly twenty");
  assert.equal(sent.length, 1);
  assert.deepEqual([sent[0].text, (sent[0].files as { name: string }[]).map(f => f.name)], ["exactly twenty", ["a.bin", "b.bin"]]);
  await view.unmount();
});

await GlobalRegistrator.unregister();
console.log("PASS happy-dom globals registered only for this file and removed at the end");

// #1611 in happy-dom: the real Composer. The Attach button opens the native picker, a picked, dropped or
// pasted file of any type becomes a chip, Remove moves focus to the next attachment or the message field,
// and each chip's name, size and error are in its accessible text. Out of scope: appearance and the
// browser's own file dialog. Registers happy-dom's globals for this file only. Synthetic files only.
import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register();
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { default: assert } = await import("node:assert/strict");
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { default: Composer } = await import("../app/composer");
const { UIProvider } = await import("../app/ui");
const { setChatScope } = await import("../lib/chat-memory");
const capability = { files: true as const, maxFiles: 10, maxFileBytes: 10485760, maxTotalBytes: 26214400, images: { max: 4, maxBytes: 5242880 } };

async function test(name: string, check: () => Promise<void>) {
  await check();
  console.log("PASS", name);
}
const settle = (ms = 30) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
const sent: Record<string, unknown>[] = [];
async function mount(session: string, attach: typeof capability | null) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const act_ = Object.assign(async (params: Record<string, unknown>) => {
    if (params.op === "queued") return { inputs: [] };
    sent.push(params);
    return { accepted: true, requestKey: params.requestKey, pickup: "keyed" };
  }, { scope: { project: "p1", session, stream: "main" } });
  await act(async () => root.render(<UIProvider><Composer target="agent" act={act_} busy={false} disabled={false} owner canChat reason=""
    model="auto" stop={() => {}} running={false} attach={attach}/></UIProvider>));
  await settle();
  return { host, async unmount() { await act(async () => root.unmount()); host.remove(); } };
}
const files = (list: File[]) => {
  const t = new DataTransfer();
  for (const f of list) t.items.add(f);
  return t.files;
};
const json = () => new File(['{"retries":3}'], "settings.json", { type: "application/json" });
const blob = () => new File([new Uint8Array([0, 1, 2, 255])], "blob.bin");
const svg = () => new File(["<svg/>"], "logo.svg", { type: "image/svg+xml" });
const chipList = (host: HTMLElement) => host.querySelector<HTMLUListElement>('ul[aria-label="Attached files"]');
const removeButtons = (host: HTMLElement) => [...host.querySelectorAll<HTMLButtonElement>("[data-remove]")];

setChatScope("owner||p1|dom");

await test("picker: the Attach files button opens a native file input with no type filter; picked files of any type become named chips", async () => {
  const view = await mount("dom1", capability);
  const button = view.host.querySelector<HTMLButtonElement>('button[aria-label="Attach files"]')!;
  const input = view.host.querySelector<HTMLInputElement>('input[type="file"]')!;
  assert.equal(input.multiple, true);
  assert.equal(input.getAttribute("accept"), null, "any file");
  assert.equal(input.tabIndex, -1);
  assert.equal(input.hidden, true);
  let opened = 0;
  input.click = () => { opened++; };
  await act(async () => button.click());
  assert.equal(opened, 1, "the button opens the picker");
  Object.defineProperty(input, "files", { configurable: true, value: files([json(), blob()]) });
  await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
  await settle();
  const list = chipList(view.host)!;
  assert.ok(list, "a list labelled Attached files");
  assert.deepEqual([...list.querySelectorAll("li")].map(li => li.textContent), ["settings.json, 13 B", "blob.bin, 4 B"], "name and size are the chip's text");
  assert.deepEqual(removeButtons(view.host).map(b => b.getAttribute("aria-label")), ["Remove settings.json", "Remove blob.bin"]);
  assert.equal(view.host.querySelector("img"), null, "no preview for a non-raster file");
  await view.unmount();
});

await test("drop and paste: a dropped SVG is a chip, never a preview; pasted files attach and Finder's names don't paste", async () => {
  const view = await mount("dom2", capability);
  const dataTransfer = new DataTransfer();
  dataTransfer.items.add(svg());
  const drag = (type: string) => {
    const e = new Event(type, { bubbles: true, cancelable: true }) as Event & { dataTransfer: DataTransfer };
    Object.defineProperty(e, "dataTransfer", { value: { types: ["Files"], files: dataTransfer.files, dropEffect: "" } });
    return e;
  };
  await act(async () => { window.dispatchEvent(drag("dragenter")); });
  const drop = drag("drop");
  await act(async () => { window.dispatchEvent(drop); });
  await settle();
  assert.equal(drop.defaultPrevented, true);
  assert.deepEqual(removeButtons(view.host).map(b => b.getAttribute("aria-label")), ["Remove logo.svg"]);
  assert.equal(view.host.querySelector("img"), null, "SVG is never previewed");
  const textarea = view.host.querySelector("textarea")!;
  const paste = (list: File[], text: string) => {
    const e = new Event("paste", { bubbles: true, cancelable: true }) as Event & { clipboardData: unknown };
    Object.defineProperty(e, "clipboardData", { value: { files: files(list), getData: (t: string) => t === "text/plain" ? text : "" } });
    textarea.dispatchEvent(e);
    return e;
  };
  let e!: Event;
  await act(async () => { e = paste([json(), blob()], "settings.json\rblob.bin"); });
  await settle();
  assert.equal(e.defaultPrevented, true, "only the names: suppressed");
  await act(async () => { e = paste([], "plain words"); });
  assert.equal(e.defaultPrevented, false, "a text paste is untouched");
  assert.deepEqual(removeButtons(view.host).map(b => b.getAttribute("aria-label")), ["Remove logo.svg", "Remove settings.json", "Remove blob.bin"]);
  await view.unmount();
});

await test("Remove: focus moves to the next attachment's Remove, and to the message field after the last", async () => {
  const view = await mount("dom3", capability);
  const input = view.host.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(input, "files", { configurable: true, value: files([json(), blob(), svg()]) });
  await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
  await settle();
  let [first, second] = removeButtons(view.host);
  first.focus();
  await act(async () => first.click());
  await settle();
  assert.equal(document.activeElement?.getAttribute("aria-label"), "Remove blob.bin", "the next chip");
  [first, second] = removeButtons(view.host);
  second.focus();
  await act(async () => second.click());
  await settle();
  assert.equal(document.activeElement, view.host.querySelector("textarea"), "after the last chip, the message field");
  await act(async () => removeButtons(view.host)[0].click());
  await settle();
  assert.equal(chipList(view.host), null, "no list when nothing is attached");
  await view.unmount();
});

await test("older host: the button says Attach images; a JSON file's chip carries the update copy, described on its Remove; Send is blocked", async () => {
  const view = await mount("dom4", null);
  assert.ok(view.host.querySelector('button[aria-label="Attach images"]'));
  const input = view.host.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(input, "files", { configurable: true, value: files([json()]) });
  await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
  await settle();
  const remove = removeButtons(view.host)[0];
  const described = document.getElementById(remove.getAttribute("aria-describedby")!);
  assert.equal(described?.textContent, "settings.json: this host accepts images only. Update LM on the host to attach other files.");
  const textarea = view.host.querySelector("textarea")!;
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    setter.call(textarea, "cfg");
    textarea.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await settle();
  const before = sent.length;
  await act(async () => { textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
  await settle();
  assert.equal(sent.length, before, "nothing sent");
  assert.equal(view.host.querySelector('[role="alert"]')?.textContent, "Remove the attachments marked above, then send.");
  assert.ok(sent.every(p => !("files" in p)), "no request carries files");
  await view.unmount();
});

await GlobalRegistrator.unregister();
console.log("PASS happy-dom globals registered only for this file and removed at the end");

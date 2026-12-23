// Task 53 in happy-dom: the real Composer's round button is Send while idle and Stop while a turn runs with nothing
// typed. Typed text (or an attachment) turns it back into Send, which sends while the turn keeps running, and
// clearing the input makes it Stop again. Stop is icon-only with the accessible name "Stop", a tooltip and the Esc
// shortcut, and the old "Stop" pill is gone. Out of scope: appearance (checked in a browser). Synthetic text only.
import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register();
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { default: assert } = await import("node:assert/strict");
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { default: Composer } = await import("../app/composer");
const { UIProvider } = await import("../app/ui");
const { setChatScope } = await import("../lib/chat-memory");

async function test(name: string, check: () => Promise<void>) {
  await check();
  console.log("PASS", name);
}
const settle = (ms = 30) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
type State = { running: boolean; owner?: boolean; disabled?: boolean };
async function mount(session: string, start: State) {
  const calls: Record<string, unknown>[] = [];
  let stops = 0;
  const act_ = Object.assign(async (params: Record<string, unknown>) => {
    if (params.op === "queued") return { inputs: [] };
    calls.push(params);
    return { accepted: true, requestKey: params.requestKey, pickup: "keyed" };
  }, { scope: { project: "p1", session, stream: "main" } });
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const render = async ({ running, owner = true, disabled = false }: State) => {
    await act(async () => root.render(<UIProvider><Composer target="agent" act={act_} busy={false} disabled={disabled} owner={owner}
      canChat reason="" model="auto" stop={() => { stops++; }} running={running} attach={null}/></UIProvider>));
    await settle();
  };
  await render(start);
  return {
    host, render, calls, sends: () => calls.filter(p => p.op === "send"), stops: () => stops,
    async unmount() { await act(async () => root.unmount()); host.remove(); },
  };
}
type View = Awaited<ReturnType<typeof mount>>;
const box = (v: View) => v.host.querySelector("textarea")!;
// The composer's round button, whatever it is labelled: the toolbar's last button.
const round = (v: View) => [...v.host.querySelectorAll<HTMLButtonElement>(".toolbar button")].at(-1)!;
const labels = (v: View) => [...v.host.querySelectorAll("button")].map(b => b.getAttribute("aria-label"));
const icon = (b: HTMLElement) => b.querySelector("svg")?.getAttribute("class") ?? "";
async function write(v: View, text: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box(v), text);
    box(v).dispatchEvent(new Event("input", { bubbles: true }));
  });
  await settle();
}
async function enter(v: View) {
  await act(async () => { box(v).dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
  await settle(60);
}
// detail is the click count: 1 for a pointer click, 2 for the second click of a double-click, and 0 when the
// browser activates a focused button from the keyboard (Enter or Space).
async function press(b: HTMLElement, detail: number) {
  await act(async () => { b.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail })); });
  await settle(60);
}
function isSend(v: View) {
  const b = round(v);
  assert.equal(b.getAttribute("aria-label"), "Send message");
  assert.equal(b.dataset.action, "send");
  assert.match(icon(b), /lucide-arrow-up/);
  assert.equal(b.getAttribute("aria-keyshortcuts"), null);
  return b;
}
function isStop(v: View) {
  const b = round(v);
  assert.equal(b.getAttribute("aria-label"), "Stop", "accessible name Stop");
  assert.equal(b.dataset.action, "stop");
  assert.match(icon(b), /lucide-square/, "the square stop glyph");
  assert.equal(b.textContent, "", "icon only: no Stop word");
  assert.equal(b.getAttribute("aria-keyshortcuts"), "Escape");
  assert.ok(b.classList.contains("send"), "the same round send circle");
  return b;
}

setChatScope("owner||p1|stop");

await test("(1) idle: the round button is Send as before: off while empty, Enter and a click send, and there is no Stop", async () => {
  const v = await mount("s1", { running: false });
  assert.equal(isSend(v).disabled, true);
  assert.ok(!labels(v).some(l => l === "Stop" || l === "Interrupt turn"), "no Stop control while idle");
  await write(v, "first");
  assert.equal(isSend(v).disabled, false);
  await enter(v);
  await write(v, "second");
  await press(round(v), 1);
  assert.deepEqual(v.sends().map(p => p.text), ["first", "second"]);
  assert.equal(v.stops(), 0);
  await v.unmount();
});

await test("(2) running with empty input: the round button is an icon-only Stop that stops the turn; the Stop pill is gone", async () => {
  const v = await mount("s2", { running: true });
  const b = isStop(v);
  assert.equal(b.disabled, false);
  assert.equal(v.host.querySelectorAll(".toolbar button").length, 4, "Attach, Model, Reasoning effort and the round button only");
  assert.equal(labels(v).filter(l => l === "Stop" || l === "Interrupt turn").length, 1, "one stop control");
  assert.equal(v.host.querySelector(".stop"), null, "no pill");
  assert.ok(![...v.host.querySelectorAll("button")].some(x => x.textContent?.trim() === "Stop"), "no button shows the word");
  await press(b, 1);
  assert.equal(v.stops(), 1, "a click stops");
  await press(b, 0);
  assert.equal(v.stops(), 2, "a keyboard press (Enter or Space on the focused button) stops");
  assert.equal(v.sends().length, 0);
  await v.unmount();
});

await test("(2) Stop has a tooltip with its shortcut when focused", async () => {
  const v = await mount("s2t", { running: true });
  await act(async () => { isStop(v).focus(); });
  await settle(450);
  const tips = [...document.querySelectorAll('[role="tooltip"]')].map(t => t.textContent);
  assert.ok(tips.includes("Stop (Esc)"), "tooltip: " + JSON.stringify(tips));
  await v.unmount();
});

await test("(3) running with text typed: the same button is Send, and Enter or a click sends while the turn keeps running", async () => {
  const v = await mount("s3", { running: true });
  const node = isStop(v);
  await write(v, "while you work");
  assert.equal(isSend(v), node, "one button that changes in place");
  assert.equal(node.disabled, false);
  await press(node, 1);
  assert.deepEqual(v.sends().map(p => p.text), ["while you work"], "a click sends");
  assert.equal(v.stops(), 0, "sending never stops the turn");
  assert.equal(box(v).value, "");
  isStop(v);
  await write(v, "and this");
  isSend(v);
  await enter(v);
  assert.deepEqual(v.sends().map(p => p.text), ["while you work", "and this"], "Enter sends");
  assert.equal(v.stops(), 0);
  await enter(v);
  assert.equal(v.stops(), 0, "Enter in an empty field never stops");
  assert.equal(v.sends().length, 2);
  await v.unmount();
});

await test("(3) the second click of a double-clicked Send doesn't stop the turn it just sent into", async () => {
  const v = await mount("s3d", { running: true });
  await write(v, "quick");
  await press(round(v), 1);
  isStop(v);
  await press(round(v), 2);
  assert.deepEqual([v.sends().map(p => p.text), v.stops()], [["quick"], 0]);
  await v.unmount();
});

await test("(4) clearing the input while the turn runs makes it Stop again; whitespace counts as empty", async () => {
  const v = await mount("s4", { running: true });
  await write(v, "draft");
  isSend(v);
  await write(v, "");
  isStop(v);
  await write(v, "   \n");
  isStop(v);
  await write(v, "/steer go left");
  assert.equal(round(v).getAttribute("aria-label"), "Steer turn", "an explicit /steer is still Steer");
  await v.unmount();
});

await test("turn ends: Stop becomes an off Send; a viewer never gets Stop; offline, Stop is off", async () => {
  const v = await mount("s5", { running: true });
  isStop(v);
  await v.render({ running: false });
  assert.equal(isSend(v).disabled, true);
  await v.render({ running: true, owner: false });
  assert.equal(isSend(v).disabled, true, "only the owner can stop");
  await v.render({ running: true, disabled: true });
  const b = isStop(v);
  assert.equal(b.disabled, true, "no live connection");
  await v.unmount();
});

await test("an attachment is input too: running with only a file attached shows Send, removing it shows Stop", async () => {
  const v = await mount("s6", { running: true });
  const input = v.host.querySelector<HTMLInputElement>('input[type="file"]')!;
  const t = new DataTransfer();
  t.items.add(new File([new Uint8Array([137, 80, 78, 71])], "shot.png", { type: "image/png" }));
  Object.defineProperty(input, "files", { configurable: true, value: t.files });
  await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
  await settle();
  isSend(v);
  await act(async () => { v.host.querySelector<HTMLButtonElement>("[data-remove]")!.click(); });
  await settle();
  isStop(v);
  await v.unmount();
});

await GlobalRegistrator.unregister();

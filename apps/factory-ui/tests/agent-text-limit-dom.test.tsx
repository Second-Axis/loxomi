// #2794 in happy-dom: the real Composer on an agent's main chat refuses text over 32,000 characters before sending.
// Send stays disabled with a status note and a count, the draft keeps every character (paste included), and plain
// chats keep 100,000. Frontend-lead's mixed draft (#2794 r3): files plus 32,001 characters are refused with zero
// requests, survive a chat switch in their own chat only, and go once at 32,000 with exact bytes. Out of scope:
// appearance. Registers happy-dom's globals for this file only. Synthetic text and files.
import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register();
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { default: assert } = await import("node:assert/strict");
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { default: Composer } = await import("../app/composer");
const { UIProvider } = await import("../app/ui");
const { setChatScope } = await import("../lib/chat-memory");
const capability = { files: true as const, fileOnly: true as const, maxFiles: 10, maxFileBytes: 10485760, maxTotalBytes: 26214400, images: { max: 4, maxBytes: 5242880 } };

async function test(name: string, check: () => Promise<void>) {
  await check();
  console.log("PASS", name);
}
const settle = (ms = 30) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
type Calls = Record<string, unknown>[];
// One chat's act: every request it gets except the reload listing ("queued") is counted.
function chat(session: string) {
  const calls: Calls = [];
  const act_ = Object.assign(async (params: Record<string, unknown>) => {
    if (params.op === "queued") return { inputs: [] };
    calls.push(params);
    return { accepted: true, requestKey: params.requestKey, pickup: "keyed" };
  }, { scope: { project: "p1", session, stream: "main" } });
  return { act: act_, calls };
}
type Chat = ReturnType<typeof chat>;
async function mount(c: Chat, agent: boolean, target = "agent") {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const render = (to: Chat, name: string) => act(async () => root.render(<UIProvider><Composer target={name} act={to.act} busy={false} disabled={false} owner canChat
    reason="" model="auto" stop={() => {}} running={false} attach={capability} agent={agent}/></UIProvider>));
  await render(c, target);
  await settle();
  return { host, render: async (to: Chat, name: string) => { await render(to, name); await settle(); },
    async unmount() { await act(async () => root.unmount()); host.remove(); } };
}
type View = Awaited<ReturnType<typeof mount>>;
const box = (v: View) => v.host.querySelector("textarea")!;
const sendButton = (v: View) => v.host.querySelector<HTMLButtonElement>('button[aria-label="Send message"], button[aria-label="Steer turn"]')!;
const note = (v: View) => v.host.querySelector("#composeDetail");
const counter = (v: View) => v.host.querySelector("#composeCount");
const chipNames = (v: View) => [...v.host.querySelectorAll<HTMLButtonElement>("[data-remove]")].map(b => b.getAttribute("aria-label"));
const sends = (c: Chat) => c.calls.filter(p => p.op === "send" || p.op === "steer");
async function write(v: View, text: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box(v), text);
    box(v).dispatchEvent(new Event("input", { bubbles: true }));
  });
  await settle();
}
// A text paste: the composer's handler sees it first (files only attach), then the browser inserts the text.
async function paste(v: View, text: string) {
  const e = new Event("paste", { bubbles: true, cancelable: true }) as Event & { clipboardData: unknown };
  Object.defineProperty(e, "clipboardData", { value: { files: new DataTransfer().files, getData: (t: string) => t === "text/plain" ? text : "" } });
  await act(async () => { box(v).dispatchEvent(e); });
  assert.equal(e.defaultPrevented, false, "a text paste is never suppressed");
  if (box(v).maxLength >= 0 && box(v).maxLength < box(v).value.length + text.length) text = text.slice(0, box(v).maxLength - box(v).value.length);
  await write(v, box(v).value + text);
}
async function enter(v: View) {
  await act(async () => { box(v).dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
  await settle(60);
}
async function click(v: View) { await act(async () => { sendButton(v).click(); }); await settle(60); }
async function pick(v: View, files: File[]) {
  const input = v.host.querySelector<HTMLInputElement>('input[type="file"]')!;
  const t = new DataTransfer();
  for (const f of files) t.items.add(f);
  Object.defineProperty(input, "files", { configurable: true, value: t.files });
  await act(async () => { input.dispatchEvent(new Event("change", { bubbles: true })); });
  await settle();
}
const JSON_TEXT = '{"retries":3}', BINARY = new Uint8Array([0, 1, 2, 255, 128, 7]);
const json = () => new File([JSON_TEXT], "settings.json", { type: "application/json", lastModified: 1 });
const binary = () => new File([BINARY], "blob.bin", { lastModified: 2 });

setChatScope("owner||p1|agent-text");

await test("agent chat: exactly 32,000 characters sends once; the count shows from 28,800 and isn't a live region", async () => {
  const A = chat("at1");
  const v = await mount(A, true);
  await write(v, "a".repeat(28_799));
  assert.equal(counter(v), null, "under 90%: no count");
  await write(v, "a".repeat(28_800));
  assert.equal(counter(v)?.textContent, "28,800 / 32,000 characters");
  assert.equal(counter(v)?.getAttribute("role"), null, "described text, not announced on every keystroke");
  await write(v, "a".repeat(32_000));
  assert.deepEqual([counter(v)?.textContent, counter(v)?.className, note(v), sendButton(v).disabled],
    ["32,000 / 32,000 characters", "reason", null, false]);
  assert.equal(box(v).getAttribute("aria-describedby"), "composeCount");
  await enter(v);
  assert.deepEqual(sends(A).map(p => (p.text as string).length), [32_000]);
  assert.equal(box(v).value, "", "the draft went with the send");
  await v.unmount();
});

await test("agent chat: 32,001 is refused before sending: Send disabled, a status note and the count, Enter and click send nothing, the text stays", async () => {
  const A = chat("at2");
  const v = await mount(A, true);
  await write(v, "a".repeat(32_001));
  assert.deepEqual([note(v)?.textContent, note(v)?.getAttribute("role"), note(v)?.className],
    ["Agent messages can be up to 32,000 characters.", "status", "reason"]);
  assert.deepEqual([counter(v)?.textContent, counter(v)?.className], ["32,001 / 32,000 characters", "reason error"]);
  assert.equal(box(v).getAttribute("aria-describedby"), "composeDetail composeCount");
  assert.equal(sendButton(v).disabled, true);
  await enter(v);
  await click(v);
  assert.deepEqual(A.calls, [], "no request at all");
  assert.equal(box(v).value.length, 32_001, "every character kept");
  // Back at the limit, it goes.
  await write(v, "a".repeat(32_000));
  assert.deepEqual([note(v), sendButton(v).disabled, box(v).getAttribute("aria-describedby")], [null, false, "composeCount"]);
  await click(v);
  assert.deepEqual(sends(A).map(p => (p.text as string).length), [32_000]);
  assert.equal(box(v).getAttribute("aria-describedby"), null, "nothing to describe once it's sent");
  await v.unmount();
});

await test("agent chat: /steer counts what goes out (after \"/steer \"): 32,000 steers, 32,001 is refused", async () => {
  const A = chat("at3");
  const v = await mount(A, true);
  await write(v, "/steer " + "s".repeat(32_001));
  assert.deepEqual([note(v)?.textContent, sendButton(v).disabled], ["Agent messages can be up to 32,000 characters.", true]);
  await enter(v);
  assert.deepEqual(A.calls, []);
  await write(v, "/steer " + "s".repeat(32_000));
  assert.deepEqual([note(v), sendButton(v).disabled], [null, false]);
  await enter(v);
  assert.deepEqual(sends(A).map(p => [(p.text as string).length, p.steer]), [[32_000, true]]);
  await v.unmount();
});

await test("plain chat: 100,000 characters send, with no count or note; the field still allows 100,000", async () => {
  const P = chat("pl1");
  const v = await mount(P, false, "Plain chat");
  assert.equal(box(v).maxLength, 100_000);
  await write(v, "p".repeat(100_000));
  assert.deepEqual([counter(v), note(v), sendButton(v).disabled], [null, null, false]);
  await enter(v);
  assert.deepEqual(sends(P).map(p => (p.text as string).length), [100_000]);
  await v.unmount();
});

await test("paste over the limit keeps every character: the field allows 100,000 on an agent chat too, and the paste isn't suppressed", async () => {
  const A = chat("at4");
  const v = await mount(A, true);
  assert.equal(box(v).maxLength, 100_000, "never cut to 32,000");
  await write(v, "x".repeat(20_000));
  await paste(v, "y".repeat(12_001));
  assert.equal(box(v).value.length, 32_001, "the whole paste is in the draft");
  assert.equal(box(v).value.slice(-12_001), "y".repeat(12_001));
  assert.deepEqual([note(v)?.textContent, sendButton(v).disabled], ["Agent messages can be up to 32,000 characters.", true]);
  assert.deepEqual(A.calls, []);
  await v.unmount();
});

await test("mixed draft (#2794 r3): JSON + binary + a 32,001-character paste is refused with zero requests, survives a chat switch in its own chat only, and goes once at 32,000 with exact bytes", async () => {
  const A = chat("mixA"), B = chat("mixB");
  const v = await mount(A, true, "agent-a");
  await pick(v, [json()]);
  await pick(v, [binary()]);
  await paste(v, "m".repeat(32_001));
  assert.deepEqual(chipNames(v), ["Remove settings.json", "Remove blob.bin"]);
  assert.deepEqual([note(v)?.textContent, counter(v)?.textContent, sendButton(v).disabled],
    ["Agent messages can be up to 32,000 characters.", "32,001 / 32,000 characters", true]);
  await enter(v);
  await click(v);
  assert.deepEqual([A.calls.length, B.calls.length], [0, 0], "zero requests");
  assert.equal(box(v).value, "m".repeat(32_001), "the text in full");
  // Another chat: empty, nothing of A's, and it gets nothing.
  await v.render(B, "agent-b");
  assert.deepEqual([box(v).value, chipNames(v), note(v), counter(v)], ["", [], null, null]);
  // Back: A's draft text (all 32,001) and both files are there.
  await v.render(A, "agent-a");
  assert.equal(box(v).value, "m".repeat(32_001));
  assert.deepEqual(chipNames(v), ["Remove settings.json", "Remove blob.bin"]);
  assert.equal(sendButton(v).disabled, true);
  // Trim one character: exactly one send, 32,000 characters, the files' exact bytes.
  await write(v, "m".repeat(32_000));
  assert.equal(sendButton(v).disabled, false);
  await click(v);
  await click(v);   // a second press finds an empty draft and sends nothing
  const sent = sends(A);
  assert.equal(sent.length, 1, "exactly one send");
  assert.equal(sent[0].text, "m".repeat(32_000));
  const files = sent[0].files as { name: string; data: string }[];
  assert.deepEqual(files.map(f => f.name), ["settings.json", "blob.bin"]);
  assert.ok(Buffer.from(files[0].data, "base64").equals(Buffer.from(JSON_TEXT)), "JSON bytes equal");
  assert.ok(Buffer.from(files[1].data, "base64").equals(Buffer.from(BINARY)), "binary bytes equal");
  assert.deepEqual(B.calls, [], "chat B never received them");
  await v.render(B, "agent-b");
  assert.deepEqual([box(v).value, chipNames(v)], ["", []]);
  await v.unmount();
});

await GlobalRegistrator.unregister();
console.log("PASS happy-dom globals registered only for this file and removed at the end");

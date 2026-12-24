// The person at the hosted page, for runs without a browser (task 886). A program opens this with an address, as it
// opens a browser. It follows the relay to the page, runs the served config.js and app.js in happy-dom with a stand-in for
// Google, signs in, presses Connect and goes where the page sends it. Each thing the person has to do is a line in `log`.
//   PERSON=<settings.json> bun page-person.ts <address>
// settings: { ui, dir, proxy, ca, tokenFile, log, press?: "Connect" | "Cancel", project?, agent? }
import { appendFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const s = JSON.parse(readFileSync(process.env.PERSON!, "utf8")) as { ui: string; dir: string; proxy: string; ca: string; tokenFile: string; log: string; press?: string; project?: string; agent?: string };
const did = (step: string, more: object = {}) => appendFileSync(s.log, JSON.stringify({ step, ...more }) + "\n");
const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
const native = { fetch: globalThis.fetch, Response, Request, Headers, ReadableStream, WritableStream, TransformStream, TextEncoder, TextDecoder, TextDecoderStream, AbortController, AbortSignal };
async function until<T>(what: string, ok: () => T | null | undefined | false, ms = 10_000): Promise<T> {
  for (const end = Date.now() + ms; Date.now() < end; await wait(20)) { const v = ok(); if (v) return v; }
  did("stuck", { what, page: document.body.textContent!.replace(/\s+/g, " ").trim() });
  process.exit(1);
}

const ca = readFileSync(s.ca, "utf8"), here = (url: string) => /^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(url);
const get = (url: string, init: RequestInit = {}) => native.fetch(url, { ...init, ...(here(url) ? {} : { proxy: s.proxy, tls: { ca } }) } as RequestInit);
const start = await get(process.argv.at(-1)!, { redirect: "manual" });
const at = start.headers.get("location");
if (start.status !== 302 || !at) { did("refused", { status: start.status, page: (await start.text()).replace(/<[^>]+>/g, " ").trim() }); process.exit(1); }
const page = new URL(at);

const { GlobalRegistrator } = await import(Bun.resolveSync("@happy-dom/global-registrator", s.ui));
GlobalRegistrator.register({ url: page.href });
Object.assign(globalThis, native);
document.body.innerHTML = '<div id="root"></div>';
let gone = "";
Object.defineProperty(window.location, "replace", { configurable: true, value: (to: string) => { gone = to; } });
// A browser names the page's origin, except when a page reads from its own.
globalThis.fetch = ((url: string, init: RequestInit = {}) => {
  const headers = new Headers(init.headers), to = new URL(url, page);
  if (to.origin !== page.origin || (init.method ?? "GET") !== "GET") headers.set("origin", page.origin);
  return get(to.href, { ...init, headers });
}) as typeof fetch;
let button: HTMLElement | undefined, signedIn: ((r: { credential: string }) => void) | undefined;
Object.assign(globalThis, {
  google: { accounts: { id: { initialize: (o: { callback: typeof signedIn }) => { signedIn = o.callback; }, renderButton: (el: HTMLElement) => { button = el; }, prompt() {}, disableAutoSelect() {} } } },
});
const files = mkdtempSync(join(s.dir, "page-"));
for (const name of ["config.js", "app.js"]) {
  const res = await get(new URL("/" + name, page).href);
  if (!res.ok) throw new Error(name + ": " + res.status);
  writeFileSync(join(files, name), await res.text());
  await import(join(files, name));
}
await until("Google's button", () => button && signedIn);
did("signs in with Google");
signedIn!({ credential: readFileSync(s.tokenFile, "utf8").trim() });
const press = (text: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent!.trim() === text && !b.disabled);
const pick = async (label: string, option: string) => {
  const field = await until(label, () => document.getElementById([...document.querySelectorAll("label")].find(l => l.textContent === label)?.htmlFor ?? "-"));
  field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  const o = await until(option, () => [...document.querySelectorAll<HTMLElement>("[role=option]")].find(x => x.textContent === option));
  o.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  did("chooses " + option);
  await wait(100);
};
if (s.project) await pick("Project", s.project);
await until("Connect", () => press("Connect"));
if (s.agent) await pick("Main agent", s.agent);
const seen = document.querySelector("main")!.textContent!.replace(/\s+/g, " ").trim();
const go = await until(s.press ?? "Connect", () => press(s.press ?? "Connect"));
did("presses " + (s.press ?? "Connect"), { page: seen });
go.click();
await until("the way back", () => gone);
const back = await get(gone, { redirect: "manual" }).catch(e => ({ status: 0, text: async () => String(e) }));
did("is back", { host: new URL(gone).host.replace(/:\d+$/, ""), status: back.status });
process.exit(0);

// File attachments on the BUILT hosted app.js, end to end over real sockets (#2703 for #1849; #1611 any file type,
// #2700 the 20 MiB hosted budget, #2091 agent file-only sends). Every page load is a FRESH bun process (this file
// with --page): happy-dom from the UI root, the built app.css, a kept synthetic Google ID token, and the page's own
// fetch going over HTTP to the REAL relay.ts on a disposable port. The REAL connector (connector.ts) dials the relay
// over a WebSocket, re-verifies the token, finds the approved owner binding in a temp dir and runs each owner op
// through the REAL owner bridge (ownerBridge.ts → this UI root's lib/bridge.ts), which talks to a disposable
// self-host: HarnessServer + Roles (Factory agents) + AgentLoop + the host's AttachmentStore, from the host tree.
// The agents' engines are fakes: each turn that carries a files manifest reads every listed file through the host's
// `attachment` tool, and the suite hashes the stored bytes. Google keys are a local test issuer; nothing external.
//
// The browser emulation adds exactly what a browser adds: the Origin header on every fetch. One scenario also pads
// one send body past the relay's MAX_BODY, as a client that bypassed the composer would send.
//
// Matrix:
//   packages/remote/.test-host-root (git-ignored, one line: a tree path): the self-host's tree, default this checkout.
//   Point it at a tree with #2091 (72c0eaa) and case d flips from its named XFAIL to PASS.
// XFAILs are named and conditional: #2700's (queue-ui) apply only while this UI root's composer-files.ts has no
// `attachmentCeiling`; #2091's only while the host doesn't declare attachments.fileOnly. Otherwise they must pass.
// UI root: packages/remote/.test-ui-root when present, else this checkout's apps/factory-ui. Skipped (and says so)
// when that root has no real node_modules: never built against a symlinked one.
//   bun test packages/remote/test/hosted-files.test.ts
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
const LEAD_TEAM = new URL("../../core/test/fixtures/lead-team", import.meta.url).pathname;

const at = process.argv.indexOf("--page");
if (at >= 0) await page(process.argv.slice(at + 1));
else await suite();

// ─── Shared: deterministic file bytes, rebuilt identically in the page and the suite ─────────────────────────────
type FileSpec = { name: string; type: string; size?: number; seed?: number; text?: string; png?: boolean; sentinel?: string };
// Inside the function: the page runs before this module's top-level constants are initialised.
function bytesOf(f: FileSpec): Uint8Array<ArrayBuffer> {
  if (f.text !== undefined) return new Uint8Array(new TextEncoder().encode(f.text));
  // xorshift32 per seed: a periodic pattern repeats across files, so one file's bytes (an image preview's data URL)
  // could contain another's base64 prefix and trip the leak check by coincidence.
  const out = new Uint8Array(f.size ?? 0);
  let x = (Math.imul((f.seed ?? 1) + 1, 0x9e3779b1) >>> 0) || 1;
  for (let i = 0; i < out.length; i++) { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; x >>>= 0; out[i] = x & 255; }
  if (f.png) out.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].slice(0, Math.min(8, out.length)));
  if (f.sentinel) out.set(new TextEncoder().encode(f.sentinel), 64);
  return out;
}

type Step =
  | { until: string; ms?: number } | { untilEntries: number; ms?: number } | { untilChip: string; ms?: number } | { settled: number }
  | { click: string } | { type: string } | { typeFill: { marker: string; length: number } }
  | { pick: FileSpec[] } | { drop: FileSpec[] } | { hint: string } | { send: true } | { wait: number } | { snap: string }
  | { inflateNextSend: number };
type Scenario = { relayUrl: string; clientId: string; domain: string; origin: string; token: string; steps: Step[]; forbidden: string[]; trace?: string };
type Snap = {
  visible: string; chips: { name: string; error: string }[]; announced: string[]; entries: { text: string; buttons: string[] }[];
  send: string; detail: string; textarea: string;
};
type Req = { op: string; status: number; bytes: number; key: string; session: string; answer?: string };
type Run = { snaps: Record<string, Snap>; hints: Record<string, string>; requests: Req[]; errors: string[]; found: string[]; timedOut: string[] };

// ─── One page load (a fresh bun process) ──────────────────────────────────────────────────────────────────────────
async function page([ui, app, css, scenarioFile]: string[]) {
  const sc: Scenario = JSON.parse(readFileSync(scenarioFile!, "utf8"));
  const bunFetch = globalThis.fetch;
  const { GlobalRegistrator } = await import(Bun.resolveSync("@happy-dom/global-registrator", ui!));
  const native = { Response, Request, Headers, ReadableStream, WritableStream, TransformStream, TextEncoder, TextDecoder, TextDecoderStream, AbortController, AbortSignal };
  GlobalRegistrator.register({ url: sc.origin + "/", settings: { device: { prefersReducedMotion: "reduce" } } });
  Object.assign(globalThis, native);

  const t0 = Date.now();
  const { appendFileSync } = await import("node:fs");
  const trace = (what: string) => { if (sc.trace) appendFileSync(sc.trace, (Date.now() - t0) + "ms " + what + "\n"); };
  const errors: string[] = [];
  const original = console.error;
  console.error = (...a: unknown[]) => { errors.push(a.map(String).join(" ").slice(0, 300)); };
  window.addEventListener("error", e => errors.push("error: " + String((e as ErrorEvent).message)));
  window.addEventListener("unhandledrejection", e => errors.push("rejection: " + String((e as PromiseRejectionEvent).reason)));
  process.on("uncaughtException", e => errors.push("uncaught: " + String(e)));

  sessionStorage.setItem("loxomi.remote.idToken", sc.token);
  const style = document.createElement("style");
  style.textContent = readFileSync(css!, "utf8");
  document.head.append(style);
  document.body.innerHTML = '<div id="root"></div>';
  (globalThis as Record<string, unknown>).LOXOMI_REMOTE = Object.freeze({ relayUrl: sc.relayUrl, clientId: sc.clientId, domain: sc.domain });
  (globalThis as Record<string, unknown>).google = { accounts: { id: { initialize() {}, renderButton() {}, prompt() {}, disableAutoSelect() {} } } };

  // The browser's part of every request: its Origin. Everything else is the page's own request, over real HTTP.
  const requests: Req[] = [];
  let inflate = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    headers.set("origin", sc.origin);
    let body: BodyInit | null = init?.body ?? null;
    let parsed: Record<string, unknown> = {};
    if (typeof body === "string") {
      try { parsed = JSON.parse(body); } catch { /* not JSON */ }
      if (inflate && parsed.op === "send") {
        // As a client that bypassed the composer: the same send, padded past the relay's limit.
        body = body.slice(0, -1) + ',"padding":"' + "p".repeat(Math.max(0, inflate - body.length - 14)) + '"}';
        inflate = 0;
      }
    }
    const url = String(input);
    const op = url.endsWith("/v1/session") ? "GET /v1/session" : String(parsed.op ?? "?");
    const entry: Req = { op, status: 0, bytes: typeof body === "string" ? body.length : 0, key: String(parsed.requestKey ?? ""), session: String(parsed.session ?? "") };
    requests.push(entry);
    const res = await bunFetch(input, { ...init, headers, body });
    entry.status = res.status;
    // A refusal's own words, for the report when a case fails (error JSON only: the relay, connector, bridge or host).
    if (!res.ok) entry.answer = (await res.clone().text().catch(() => "")).slice(0, 200);
    return res;
  }) as typeof fetch;

  const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
  const clean = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();
  const root = () => document.getElementById("root")!;
  function visible() {
    const copy = root().cloneNode(true) as HTMLElement;
    for (const el of copy.querySelectorAll(".sr-only, style, script")) el.remove();
    return clean(copy.textContent);
  }
  function snap(): Snap {
    const r = root();
    const textarea = r.querySelector<HTMLTextAreaElement>(".dock textarea");
    const send = r.querySelector<HTMLButtonElement>("button.send");
    return {
      visible: visible(),
      chips: [...r.querySelectorAll('.dock .composer ul[aria-label="Attached files"] > li')].map(li => ({
        name: clean(li.querySelector("span[title]")?.textContent), error: clean(li.querySelector("span.text-destructive")?.textContent) })),
      announced: [...r.querySelectorAll(".dock .sr-only[aria-live]")].map(el => clean(el.textContent)).filter(Boolean),
      entries: [...r.querySelectorAll(".pendingList > li")].map(li => ({ text: clean(li.textContent),
        buttons: [...li.querySelectorAll("button")].map(b => clean(b.textContent) || String(b.getAttribute("aria-label"))) })),
      send: send ? (send.disabled ? "disabled" : "enabled") : "missing",
      detail: clean(r.querySelector("#composeDetail")?.textContent),
      textarea: textarea ? (textarea.disabled ? "disabled" : "enabled") : "missing",
    };
  }
  function files(specs: FileSpec[]) { return specs.map(f => new File([bytesOf(f)], f.name, { type: f.type, lastModified: 1 })); }
  function dragEvent(type: string, list: File[]) {
    const e = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(e, "dataTransfer", { value: { types: ["Files"], files: list, items: [], dropEffect: "none" } });
    return e;
  }
  function setValue(text: string) {
    const box = document.querySelector<HTMLTextAreaElement>("#root .dock textarea");
    if (!box) { errors.push("no composer textarea"); return; }
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, text);
    box.dispatchEvent(new Event("input", { bubbles: true }));
  }
  const timedOut: string[] = [];
  async function until(what: string, check: () => boolean, ms = 15000) {
    for (const end = Date.now() + ms; Date.now() < end; await wait(50)) if (check()) return;
    timedOut.push(what);
  }

  const snaps: Record<string, Snap> = {}, hints: Record<string, string> = {};
  // A page that stops making progress still reports and exits, so the suite never waits on a hung process.
  setTimeout(() => {
    errors.push("page deadline: 150 s");
    console.log(JSON.stringify({ snaps, hints, requests, errors, found: [], timedOut } satisfies Run));
    process.exit(0);
  }, 150_000).unref?.();
  await import(app!);
  for (const step of sc.steps) try {
    trace(JSON.stringify(step).slice(0, 80));
    if ("until" in step) await until("text " + step.until, () => visible().includes(step.until), step.ms);
    else if ("untilEntries" in step) await until("entries " + step.untilEntries, () => root().querySelectorAll(".pendingList > li").length === step.untilEntries, step.ms);
    else if ("settled" in step) await until("settled", () => {
      // The send left the composer (draft cleared, attach usable again) and the entry has gone.
      const r = root(), box = r.querySelector<HTMLTextAreaElement>(".dock textarea"), attach = r.querySelector<HTMLButtonElement>(".dock button.attach");
      return !!box && box.value === "" && !!attach && !attach.disabled && r.querySelectorAll(".pendingList > li").length === 0;
    }, step.settled);
    else if ("untilChip" in step) await until("chip " + step.untilChip, () => snap().chips.some(c => c.name === step.untilChip), step.ms);
    else if ("click" in step) {
      const label = [...document.querySelectorAll(".mantine-NavLink-label")].find(el => clean(el.textContent) === step.click);
      const button = label?.closest("button");
      if (!button) errors.push("no nav item " + step.click); else button.click();
    }
    else if ("type" in step) setValue(step.type);
    else if ("typeFill" in step) setValue((step.typeFill.marker + " " + "t".repeat(step.typeFill.length)).slice(0, step.typeFill.length));
    else if ("pick" in step) {
      const input = document.querySelector<HTMLInputElement>('#root .dock input[type="file"]');
      if (!input) errors.push("no file input");
      else {
        Object.defineProperty(input, "files", { value: files(step.pick), configurable: true });
        input.dispatchEvent(new Event("change", { bubbles: true }));
      }
    }
    else if ("drop" in step) {
      const list = files(step.drop);
      window.dispatchEvent(dragEvent("dragenter", list));
      window.dispatchEvent(dragEvent("dragover", list));
      window.dispatchEvent(dragEvent("drop", list));
    }
    else if ("hint" in step) {
      // The budget hint lives in the drop overlay: drag files over the page, read it, then cancel with Escape.
      window.dispatchEvent(dragEvent("dragenter", []));
      await wait(150);
      hints[step.hint] = clean(document.querySelector(".dropOverlay small")?.textContent);
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      await wait(100);
    }
    else if ("send" in step) {
      const send = document.querySelector<HTMLButtonElement>("#root button.send");
      if (!send) errors.push("no send button"); else send.click();
    }
    else if ("inflateNextSend" in step) inflate = step.inflateNextSend;
    else if ("wait" in step) await wait(step.wait);
    else if ("snap" in step) snaps[step.snap] = snap();
  } catch (e) { errors.push("step " + JSON.stringify(step).slice(0, 60) + ": " + String(e)); }
  trace("done");
  const html = document.documentElement.outerHTML;
  const found = sc.forbidden.filter(x => html.includes(x) || errors.some(e => e.includes(x)));
  console.error = original;
  console.log(JSON.stringify({ snaps, hints, requests, errors, found, timedOut } satisfies Run));
  await GlobalRegistrator.unregister();
  process.exit(0);
}

// ─── The suite ────────────────────────────────────────────────────────────────────────────────────────────────────
async function suite() {
  const { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } = await import("bun:test");
  const { scratch } = await import("./tmp");
  const root = join(import.meta.dir, "..", "..", "..");
  const uiFile = join(import.meta.dir, "..", ".test-ui-root");
  const UI = existsSync(uiFile) ? readFileSync(uiFile, "utf8").trim() : join(root, "apps/factory-ui");
  const hostFile = join(import.meta.dir, "..", ".test-host-root");
  const HOST = resolve(existsSync(hostFile) ? readFileSync(hostFile, "utf8").trim() : root);
  const modules = join(UI, "node_modules");
  const REAL = existsSync(modules) && !lstatSync(modules).isSymbolicLink() && existsSync(join(modules, "@happy-dom/global-registrator"));
  const HOSTED = existsSync(join(HOST, "packages/server/src/server.ts")) && existsSync(join(HOST, "packages/cli/src/roles.ts"));
  if (!REAL) console.log("SKIP hosted files: " + modules + " is missing, symlinked or has no happy-dom");
  if (!HOSTED) console.log("SKIP hosted files: no host tree at " + HOST);
  const RUN = REAL && HOSTED;
  // #2700 (queue-ui) lands the client ceiling and the relayed clamp together; until then its cases are named XFAILs.
  const CEILING = RUN && readFileSync(join(UI, "app/composer-files.ts"), "utf8").includes("attachmentCeiling");

  const { relayConfig } = await import("../src/config");
  const { Connector } = await import("../src/connector");
  const { MemoryEnrollments } = await import("../src/enrollment");
  const { googleVerifier } = await import("../src/google");
  const { makeLog } = await import("../src/redact");
  const { Relay } = await import("../src/relay");
  const { MAX_BODY, MAX_FRAME } = await import("../src/wire");
  const { approveOwner, ownerState, requestOwner } = await import("../src/owner");
  const { ownerDispatch } = await import("../src/ownerBridge");
  const { CLIENT_ID, DOMAIN, issuer } = await import("./fixtures");
  type Owner = (body: Record<string, unknown>, workspace: string, signal: AbortSignal) => Promise<Response>;

  const MiB = 1024 * 1024, BUDGET = 20 * MiB;
  const ORIGIN = "https://app.example.test";
  const SECRET = "connector-secret-0123456789abcdef-files";
  const W1 = "f".repeat(64);
  const OWNER = "owner@" + DOMAIN;
  const sha = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");
  const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64");
  // Private sentinels inside file contents: they must never reach the page, its errors or any relay/connector log.
  const SENTINEL = { json: "SENTINEL_FILE_JSON_7c41", bin: "SENTINEL_FILE_BIN_2e9a", only: "SENTINEL_FILE_ONLY_5d03" };
  const JSON_FILE: FileSpec = { name: "settings.json", type: "application/json", text: JSON.stringify({ retries: 3, note: SENTINEL.json }) };
  // Binary (not UTF-8) with an empty MIME, the sentinel's bytes inside; rebuilt byte for byte in the page.
  const BIN: FileSpec = { name: "data.bin", type: "", size: 2048, seed: 3, sentinel: SENTINEL.bin };
  const ONLY: FileSpec = { name: "only.bin", type: "application/octet-stream", text: "only " + SENTINEL.only };
  const forbidden = [...Object.values(SENTINEL), ...[JSON_FILE, BIN, ONLY].map(f => b64(bytesOf(f)).slice(0, 24))];

  // ── Host, relay, connector ──
  const logs: string[] = [];
  type Blob64 = { name: string; bytes: number; sha: string };
  const frames: { op: string; session: string; key: string; files: Blob64[]; images: Blob64[]; padding: number }[] = [];
  // images: the sha of each image the bridge passed on to the host (its /images route), decoded.
  const wire: { path: string; method: string; files: boolean; images: string[] }[] = [];
  const decoded = (list: unknown): Blob64[] => Array.isArray(list) ? (list as { name?: unknown; data?: unknown }[]).map(f => ({
    name: String(f.name ?? ""), bytes: typeof f.data === "string" ? Buffer.from(f.data, "base64").length : -1,
    sha: typeof f.data === "string" ? sha(Buffer.from(f.data, "base64")) : "" })) : [];
  const users: { session: string; payload: string; key: string; files: { name: string; size: number }[] }[] = [];
  type Read = { session: string; marker: string; files: { id: string; name: string; size: number; toolSha: string; storedSha: string | null }[] };
  const reads: Read[] = [];
  const mode = { older: false, stale: false };
  let h: { url: string; token: string; session(n: string): string; store: { get(scope: string, id: string): unknown }; stop(): void } | undefined;
  let relay: InstanceType<typeof Relay> | undefined, connector: InstanceType<typeof Connector> | undefined;
  let iss: Awaited<ReturnType<typeof issuer>>;
  let dir = "", app = "", css = "", dispatch!: Owner;
  let PLAIN = "", AGENT = "";

  async function startHost(home: string) {
    const core = await import(join(HOST, "packages/core/src/index.ts"));
    const { HarnessServer } = await import(join(HOST, "packages/server/src/server.ts"));
    const { Roles } = await import(join(HOST, "packages/cli/src/roles.ts"));
    const { factoryCommand } = await import(join(HOST, "packages/cli/src/factoryInit.ts"));
    const { TeamStore } = await import(join(HOST, "packages/cli/src/teamCredentials.ts"));
    type Principal = { kind: "user" | "agent"; id: string; name?: string };
    const owner: Principal = { kind: "user", id: "owner", name: "owner" };
    const ownerPool = { async accounts() { return [{ provider: "claude", name: "owner-max", tags: [] }]; }, limits() { return undefined; }, record() {} };
    const keys = () => { const map = new Map<string, string>(); return {
      async get(o: { name: string }) { return map.get(o.name) ?? null; }, async set(o: { name: string; value: string }) { map.set(o.name, o.value); },
      async delete(o: { name: string }) { return map.delete(o.name); } }; };
    const cwd = join(home, "project");
    (await import("node:fs")).mkdirSync(cwd, { recursive: true });
    await factoryCommand(["init", "--defaults", "--template", LEAD_TEAM], undefined, () => {}, { root: home, cwd });
    const ledger = new core.Ledger(join(home, "ledger.db"));
    const roles = new Roles(ledger, cwd, home);
    const scope = roles.teamScope()!;
    const team = new TeamStore(scope.dir, scope.factory, owner, { keys: keys(), agents: () => roles.factoryAgents() });
    roles.allowMembers((a: Principal) => team.isMember(a));
    const store = new core.AttachmentStore(join(home, "attachments"), { dropGraceMs: 10 * 60_000 });
    type Turn = { prompt: string; text(t: string): void; call(c: { id: string; tool: string; input: unknown }): Promise<string> };
    // A fake agent: every turn whose prompt carries a files manifest reads each listed file through the host's own
    // `attachment` tool (name, size and the sha the host reports), and the suite hashes the bytes the store holds.
    async function script(session: string, t: Turn) {
      const from = t.prompt.lastIndexOf("[Attached files from");
      if (from < 0) return;
      const own = t.prompt.slice(from);
      const marker = [...t.prompt.slice(0, from).matchAll(/CASE-[a-z0-9-]+/g)].at(-1)?.[0] ?? [...t.prompt.matchAll(/CASE-[a-z0-9-]+/g)].at(-1)?.[0] ?? "";
      const read: Read = { session, marker, files: [] };
      for (const m of own.matchAll(/^\d+\. .* · id (att_[A-Za-z0-9_-]{24})$/gm)) {
        const out = JSON.parse(await t.call({ id: crypto.randomUUID(), tool: "attachment", input: { id: m[1], as: "base64", length: 64 } }));
        const got = store.get(session, m[1]!) as { bytes(): Uint8Array } | "expired" | undefined;
        read.files.push({ id: m[1]!, name: out.name, size: out.size, toolSha: out.sha256, storedSha: got && got !== "expired" ? sha(got.bytes()) : null });
      }
      reads.push(read);
    }
    const server = new HarnessServer({
      ledger, owner, broker: new core.CapabilityBroker(), agents: roles, ownerTurnsOnly: true, attachments: store,
      makeLoop(sessionId: string, l: unknown, broker: unknown, awaitApproval: unknown) {
        const role = roles.forSession(sessionId) ?? { name: "plain", tools: [], instructions: "", turnPolicy: undefined, accepts: undefined };
        const adapter = { async run(t: Turn) { await script(sessionId, t); t.text("done"); return { outcome: "end" }; } };
        const engine = new core.AutoEngine({ owner: owner.id, cwd, scope: role.name, accepts: role.accepts,
          route: { preferred: "claude" }, adapters: { claude: adapter, codex: adapter }, pool: ownerPool });
        return new core.AgentLoop({
          ledger: l, sessionId, provider: engine, broker, agent: { kind: "agent", id: role.name }, owner,
          tools: [...role.tools, core.attachmentTool(store)], roleInstructions: role.instructions, turnPolicy: role.turnPolicy,
          onApprovalNeeded: awaitApproval, workspaces: new core.WorkspaceManager("lazy", async () => new core.LocalWorkspace(cwd)),
        });
      },
    });
    const { url } = server.start();
    ledger.subscribe((evt: { kind: string; sessionId: string; payload: unknown; requestKey?: string; files?: { name: string; size: number }[] }) => {
      server.broadcast(evt);
      if (evt.kind === "message.user") users.push({ session: evt.sessionId, payload: typeof evt.payload === "string" ? evt.payload.slice(0, 200) : "",
        key: evt.requestKey ?? "", files: (evt.files ?? []).map(f => ({ name: f.name, size: f.size })) });
    });
    roles.bind(server, 0, false);
    return { url: url as string, token: server.ownerToken as string, session: (n: string) => roles.sessions.get(n)! as string, store,
      stop() { server.stop(); roles.stop(); team.close(); ledger.close(); } };
  }

  // Every request the owner bridge makes to the host. The older-host fixture strips the declared capability from the
  // host's session answers, as a host from before #1607 sends none.
  async function hostTransport(url: string, init: RequestInit) {
    const body = typeof init.body === "string" ? init.body : "";
    const images = new URL(url).pathname.endsWith("/images") ? decoded((JSON.parse(body) as { images?: unknown }).images).map(i => i.sha) : [];
    wire.push({ path: new URL(url).pathname, method: init.method ?? "GET", files: body.includes('"files"'), images });
    const res = await fetch(url, init);
    if (!mode.older || (init.method ?? "GET") !== "GET" || !/^\/session\/[^/]+$/.test(new URL(url).pathname) || !res.ok) return res;
    const json = await res.json() as Record<string, unknown>;
    delete json.attachments;
    return Response.json(json, { status: res.status });
  }

  setDefaultTimeout(240_000);
  beforeAll(async () => {
    if (!RUN) return;
    dir = scratch("files-");
    const p = Bun.spawnSync([process.execPath, join(root, "packages/remote/scripts/bundle-hosted.ts"), UI, join(dir, "out")], { cwd: root });
    if (p.exitCode !== 0) throw new Error("hosted build failed: " + p.stderr.toString());
    app = join(dir, "out", "app.js");
    css = join(dir, "out", "app.css");
    const appBytes = readFileSync(app), cssBytes = readFileSync(css);
    console.log("hosted app.js " + appBytes.length + " bytes sha256 " + sha(appBytes) + "; app.css " + cssBytes.length + " bytes sha256 " + sha(cssBytes));
    console.log("UI root " + UI + "; host tree " + HOST + "; #2700 client ceiling in this UI: " + (CEILING ? "yes" : "no"));

    const host = await startHost(join(dir, "host"));
    h = host;
    iss = await issuer();
    const ownerDir = join(dir, "remote");
    (await import("node:fs")).mkdirSync(ownerDir, { recursive: true });
    requestOwner({ email: OWNER, sub: "sub-" + OWNER, hd: DOMAIN } as never, W1, ownerDir);
    approveOwner({ handle: ownerState(W1, ownerDir).pending.find(x => x.email === OWNER)!.handle, email: OWNER, workspace: W1 }, ownerDir);
    const real = ownerDispatch({ lib: join(UI, "lib"), lookup: async () => ({ base: host.url, token: host.token }), transport: hostTransport as typeof fetch });
    dispatch = async (body, workspace, signal) => {
      // What arrived through the real relay frame and the real connector, before the bridge sees it.
      frames.push({ op: String(body.op), session: String(body.session ?? ""), key: String(body.requestKey ?? ""), files: decoded(body.files), images: decoded(body.images),
        padding: typeof body.padding === "string" ? body.padding.length : 0 });
      const res = await real(body, workspace, signal);
      if (!mode.stale || body.op !== "detail" || !res.ok) return res;
      // A stale connector: its bridge predates the relayed clamp and declares the host's own 25 MiB.
      const json = await res.json() as { attachments?: Record<string, unknown> };
      if (json.attachments) json.attachments = { ...json.attachments, maxFileBytes: 10 * MiB, maxTotalBytes: 25 * MiB };
      return Response.json(json, { status: res.status });
    };
    relay = new Relay({ config: relayConfig({ REMOTE_WORKSPACE_DOMAIN: DOMAIN, REMOTE_GOOGLE_CLIENT_ID: CLIENT_ID, REMOTE_ALLOWED_ORIGIN: ORIGIN, PORT: "0",
      REMOTE_CONNECTORS: JSON.stringify([{ id: "home", secretSha256: sha(SECRET), workspaces: [{ id: W1, name: "Fixture workspace" }] }]) }),
      verify: googleVerifier({ clientId: CLIENT_ID, domain: DOMAIN, fetchJwks: iss.jwks }), log: makeLog(() => [], l => logs.push("relay " + l)) }).start();
    connector = new Connector({ relayUrl: relay.url.replace("http:", "ws:") + "/v1/connect", connectorId: "home", secret: SECRET, workspaces: [W1],
      verify: googleVerifier({ clientId: CLIENT_ID, domain: DOMAIN, fetchJwks: iss.jwks }), credentials: new MemoryEnrollments(),
      baseFor: async () => host.url, allowInsecureRelay: true, reconnect: false, ownerDir, owner: dispatch,
      log: makeLog(() => [SECRET], l => logs.push("connector " + l)) });
    await connector.start();
    PLAIN = String(((await (await real({ op: "new" }, W1, new AbortController().signal)).json()) as { sessionId: string }).sessionId);
    AGENT = host.session("frontend-lead");
  });
  afterAll(() => { connector?.stop(); relay?.stop(); h?.stop(); });

  let n = 0;
  async function load(steps: Step[]): Promise<Run> {
    const f = join(dir, "sc-" + ++n + ".json");
    writeFileSync(f, JSON.stringify({ relayUrl: relay!.url, clientId: CLIENT_ID, domain: DOMAIN, origin: ORIGIN, token: await iss.token(OWNER), steps, forbidden,
      trace: join(dir, "trace-" + n + ".log") } satisfies Scenario));
    // Asynchronous, so this process keeps serving the relay, connector and host while the page runs.
    const p = Bun.spawn([process.execPath, import.meta.path, "--page", UI, app, css, f], { cwd: root, stdout: "pipe", stderr: "pipe" });
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    const line = out.trim().split("\n").pop()!;
    if (p.exitCode !== 0 || !line?.startsWith("{")) throw new Error("page load failed: " + err.slice(0, 2000));
    return JSON.parse(line);
  }
  // Direct, as a client that bypassed the page: one POST to the relay with the owner's token.
  async function raw(body: string) {
    // keepalive false: the relay answers an oversized body before reading it and closes that socket (Connection:
    // close), as a browser then does; Bun's test client would otherwise reuse it.
    const r = await fetch(relay!.url + "/v1/factory", { method: "POST", body, keepalive: false,
      headers: { origin: ORIGIN, authorization: "Bearer " + await iss.token(OWNER), "content-type": "application/json" } });
    const text = await r.text();
    let json: Record<string, unknown> | null = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: r.status, json, text: text.slice(0, 300) };
  }
  async function hostUntil(check: () => boolean, ms = 20000) { for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(25)) if (check()) return true; return false; }
  const label = (session: string) => "Session " + session.slice(-8);
  const open = (who: "agent" | "plain"): Step[] => [{ until: "frontend-lead", ms: 20000 }, { click: who === "agent" ? "frontend-lead" : label(PLAIN) }, { wait: 1200 }];
  const sendsOf = (r: Run) => r.requests.filter(q => q.op === "send");
  const quietPage = (r: Run) => {
    if (r.errors.length || r.timedOut.length || r.found.length) console.log("page run: " + JSON.stringify({ requests: r.requests, errors: r.errors,
      timedOut: r.timedOut, found: r.found, snaps: Object.fromEntries(Object.entries(r.snaps).map(([k, s]) => [k, { ...s, visible: s.visible.slice(-600) }])) }));
    expect(r.errors).toEqual([]); expect(r.timedOut).toEqual([]); expect(r.found).toEqual([]);
  };
  const xfail = (name: string, why: string) => { console.log("XFAIL " + name + ": " + why); };
  const HINT_20 = "Any file type, up to 10 files of 10 MiB each, 20 MiB per message";
  const HINT_25 = "Any file type, up to 10 files of 10 MiB each, 25 MiB per message";
  const RELAY_413 = "This is over the 28 MB remote limit.";

  describe.skipIf(!RUN)("hosted files: built app.js → real relay → real connector → owner bridge → self-host", () => {
    test("the hosted ceiling: 20 MiB, and its worst-case body fits the relay's MAX_BODY", async () => {
      // Read from the source: hosted/transport.ts imports the UI through the bundle's aliases.
      const src = readFileSync(join(import.meta.dir, "..", "hosted", "transport.ts"), "utf8");
      expect(src).toMatch(/^export const attachmentCeiling: number \| null = 20 \* 1024 \* 1024;$/m);
      expect(20 * 1024 * 1024).toBe(BUDGET);
      // 20 MiB as base64, 100k characters of text at worst-case JSON escaping, and the envelope.
      expect(4 * Math.ceil(BUDGET / 3) + 600_000 + 65_536).toBeLessThanOrEqual(MAX_BODY);
      expect(MAX_BODY).toBe(28 * MiB);
      if (CEILING) expect(readFileSync(app, "utf8")).toMatch(/20971520|20\s*\*\s*1024\s*\*\s*1024/);
    });

    test("a: through the relay the owner's chat declares files, and the composer offers the hosted budget", async () => {
      const r = await load([...open("agent"), { hint: "agent" }, { snap: "open" }]);
      quietPage(r);
      const detail = r.requests.filter(q => q.op === "detail");
      expect(detail.length).toBeGreaterThan(0);
      expect(detail.every(q => q.status === 200)).toBe(true);
      expect(r.hints.agent).toMatch(/^Any file type, up to 10 files of 10 MiB each, /);
      if (!CEILING && r.hints.agent === HINT_25) return xfail("a (hint)", "the hint reads \"" + HINT_25 + "\" until queue-ui's #2700 clamps relayed requests and adds the 20 MiB client ceiling");
      expect(r.hints.agent).toBe(HINT_20);
    });

    test("b, f, g: a JSON file plus text (picker) and a binary file plus text (drop) to an agent chat arrive intact, once each", async () => {
      const before = users.length;
      const r = await load([...open("agent"),
        { pick: [JSON_FILE] }, { untilChip: "settings.json" }, { snap: "picked" },
        { type: "CASE-b1 Check this config" }, { send: true }, { settled: 20000 },
        { drop: [BIN] }, { untilChip: "data.bin" }, { snap: "dropped" },
        { type: "CASE-b2 binary round trip" }, { send: true }, { settled: 20000 }, { wait: 800 }, { snap: "sent" }]);
      quietPage(r);
      // f: attaching adds no visible "Attached N", and the live region announces it.
      for (const s of [r.snaps.picked!, r.snaps.dropped!]) {
        expect(s.visible).not.toMatch(/Attached \d+ (images?|files?)/);
        expect(s.announced).toContain("1 file attached");
      }
      expect(r.snaps.picked!.chips).toEqual([{ name: "settings.json", error: "" }]);
      expect(r.snaps.dropped!.chips).toEqual([{ name: "data.bin", error: "" }]);
      const sends = sendsOf(r);
      expect(sends.map(q => [q.session, q.status >= 200 && q.status < 300])).toEqual([[AGENT, true], [AGENT, true]]);
      // At the host: exactly one message.user per send, names intact, and the stored bytes equal the originals.
      expect(await hostUntil(() => reads.filter(x => x.marker === "CASE-b1" || x.marker === "CASE-b2").length >= 2)).toBe(true);
      const mine = users.slice(before).filter(u => u.session === AGENT);
      for (const [key, name, spec] of [[sends[0]!.key, "settings.json", JSON_FILE], [sends[1]!.key, "data.bin", BIN]] as const) {
        const got = mine.filter(u => u.key === key);
        expect(got.length).toBe(1);
        expect(got[0]!.files).toEqual([{ name, size: bytesOf(spec).length }]);
      }
      for (const [marker, spec] of [["CASE-b1", JSON_FILE], ["CASE-b2", BIN]] as const) {
        const read = reads.find(x => x.marker === marker)!;
        expect(read.files.map(f => [f.name, f.size, f.toolSha, f.storedSha])).toEqual([[spec.name, bytesOf(spec).length, sha(bytesOf(spec)), sha(bytesOf(spec))]]);
      }
      // The frames the connector handed to the bridge carried the same bytes.
      const sent = frames.filter(f => f.op === "send" && (f.key === sends[0]!.key || f.key === sends[1]!.key));
      expect(sent.map(f => f.files.map(x => [x.name, x.sha]))).toEqual([[["settings.json", sha(bytesOf(JSON_FILE))]], [["data.bin", sha(bytesOf(BIN))]]]);
    });

    test("c: a plain chat file-only send (text \"\") delivers one message.user with the file, bytes equal", async () => {
      const before = users.length;
      const r = await load([...open("plain"), { pick: [ONLY] }, { untilChip: "only.bin" }, { snap: "picked" }, { send: true },
        { settled: 20000 }, { wait: 600 }, { snap: "sent" }]);
      quietPage(r);
      expect(r.snaps.picked!.send).toBe("enabled");
      const sends = sendsOf(r);
      expect(sends.map(q => [q.session, q.status >= 200 && q.status < 300])).toEqual([[PLAIN, true]]);
      expect(await hostUntil(() => users.slice(before).some(u => u.key === sends[0]!.key))).toBe(true);
      const got = users.slice(before).filter(u => u.key === sends[0]!.key);
      expect(got.map(u => [u.session, u.payload, u.files])).toEqual([[PLAIN, "", [{ name: "only.bin", size: bytesOf(ONLY).length }]]]);
      expect(await hostUntil(() => reads.some(x => x.session === PLAIN && x.files.some(f => f.name === "only.bin")))).toBe(true);
      const read = reads.filter(x => x.session === PLAIN && x.files.some(f => f.name === "only.bin")).at(-1)!;
      expect(read.files[0]!.storedSha).toBe(sha(bytesOf(ONLY)));
    });

    test("d: an agent chat file-only send: delivers where the host declares fileOnly (#2091), else the interim", async () => {
      const before = users.length;
      const r = await load([...open("agent"), { pick: [ONLY] }, { untilChip: "only.bin" }, { snap: "picked" }, { send: true },
        { wait: 2500 }, { snap: "after" }]);
      quietPage(r);
      const declared = await (await dispatch({ op: "detail", session: AGENT }, W1, new AbortController().signal)).json() as { attachments?: { fileOnly?: boolean } };
      const fileOnly = declared.attachments?.fileOnly === true;
      if (!fileOnly) {
        // The interim (#1611 r24): Send stays disabled with the note, and nothing is sent.
        expect(r.snaps.picked!.send).toBe("disabled");
        expect(r.snaps.picked!.detail).toBe("Add a message to send files to an agent.");
        expect(sendsOf(r)).toEqual([]);
        expect(users.slice(before).filter(u => u.session === AGENT).length).toBe(0);
        return xfail("d (agent file-only)", "this host doesn't declare attachments.fileOnly; the interim holds Send with \"Add a message to send files to an agent.\" until #2091 (queue-runtime 72c0eaa) is on the host");
      }
      expect(r.snaps.picked!.send).toBe("enabled");
      const sends = sendsOf(r);
      expect(sends.map(q => [q.session, q.status >= 200 && q.status < 300])).toEqual([[AGENT, true]]);
      expect(await hostUntil(() => users.slice(before).some(u => u.key === sends[0]!.key))).toBe(true);
      expect(users.slice(before).filter(u => u.key === sends[0]!.key).map(u => [u.payload, u.files]))
        .toEqual([["", [{ name: "only.bin", size: bytesOf(ONLY).length }]]]);
    });

    test("d: an older host (no `files` declared): the images-only explanation on the chip, and no request carries files", async () => {
      mode.older = true;
      const wired = wire.length;
      try {
        const r = await load([...open("agent"), { hint: "older" }, { pick: [JSON_FILE] }, { untilChip: "settings.json" }, { type: "CASE-d2 with a file" },
          { snap: "refused" }, { send: true }, { wait: 1500 }, { snap: "after" }]);
        quietPage(r);
        expect(r.snaps.refused!.chips).toEqual([{ name: "settings.json", error: "settings.json: this host accepts images only. Update LM on the host to attach other files." }]);
        expect(r.hints.older).toMatch(/^This host accepts images only/);
        expect(sendsOf(r)).toEqual([]);
        expect(r.snaps.after!.detail).toBe("Remove the attachments marked above, then send.");
        expect(wire.slice(wired).filter(w => w.files)).toEqual([]);
      } finally { mode.older = false; }
    });

    // e: the boundary, through the whole path. 4 MiB of images, two files that bring the total to just under the
    // 20 MiB budget, and 100k characters of text.
    const IMG: FileSpec = { name: "shot.png", type: "image/png", size: 4 * MiB, seed: 5, png: true };
    const big = (extra: number): FileSpec[] => [{ name: "part-1.bin", type: "application/octet-stream", size: 8 * MiB - 8, seed: 11 },
      { name: "part-2.bin", type: "application/octet-stream", size: 8 * MiB + extra, seed: 12 }];
    // The text is each chat's own longest: a plain chat takes the composer's and bridge's 100,000 characters; a Factory
    // agent's message becomes a Queue request, which the queue caps at 32,000 (packages/core/src/factory/queue.ts).
    const targets = [{ who: "plain" as const, length: 100_000, marker: "CASE-e1p" }, { who: "agent" as const, length: 32_000, marker: "CASE-e1a" }];
    for (const t of targets) test("e: just under the 20 MiB budget (images + files + " + t.length.toLocaleString("en-US") + " characters) to " +
      (t.who === "plain" ? "a plain chat" : "an agent chat") + " delivers, bytes equal at the frame and the host", async () => {
      const session = t.who === "plain" ? PLAIN : AGENT;
      const before = users.length, wired = wire.length;
      const files = big(0);
      const total = bytesOf(IMG).length + files.reduce((s, f) => s + bytesOf(f).length, 0);
      expect(total).toBe(BUDGET - 8);
      const r = await load([...open(t.who), { pick: [IMG, ...files] }, { untilChip: "part-2.bin" }, { typeFill: { marker: t.marker, length: t.length } },
        { snap: "ready" }, { send: true }, { settled: 60000 }, { snap: "sent" }]);
      quietPage(r);
      expect(r.snaps.ready!.chips.map(c => c.error)).toEqual(["", ""]);
      const sends = sendsOf(r);
      expect(sends.map(q => [q.session, q.status >= 200 && q.status < 300])).toEqual([[session, true]]);
      expect(sends[0]!.bytes).toBeLessThan(MAX_BODY);
      console.log(t.marker + " body " + sends[0]!.bytes + " bytes, MAX_BODY − body = " + (MAX_BODY - sends[0]!.bytes) + " (" + t.who + " chat, " + t.length + " characters)");
      // Through the relay frame and the connector, before the bridge: every byte of every image and file.
      const frame = frames.find(f => f.key === sends[0]!.key)!;
      expect(frame.files.map(f => [f.name, f.sha])).toEqual(files.map(f => [f.name, sha(bytesOf(f))]));
      expect(frame.images.map(i => i.sha)).toEqual([sha(bytesOf(IMG))]);
      // At the host: the image as the bridge passed it on, and the files as the host stored them.
      expect(wire.slice(wired).filter(w => w.images.length).map(w => w.images)).toEqual([[sha(bytesOf(IMG))]]);
      expect(await hostUntil(() => reads.some(x => x.marker === t.marker), 60000)).toBe(true);
      const read = reads.find(x => x.marker === t.marker)!;
      expect(read.files.map(f => [f.name, f.size, f.storedSha])).toEqual(files.map(f => [f.name, bytesOf(f).length, sha(bytesOf(f))]));
      const got = users.slice(before).filter(u => u.key === sends[0]!.key);
      expect(got.map(u => u.session)).toEqual([session]);
      expect(got[0]!.payload.startsWith(t.marker)).toBe(true);
    });

    for (const stale of [false, true]) test("e: one byte over the budget is refused on its chip, with no request" + (stale ? " (stale connector declaring 25 MiB)" : ""), async () => {
      mode.stale = stale;
      const before = users.length;
      try {
        const files = big(9);
        const r = await load([...open("agent"), { hint: "budget" }, { pick: [IMG, ...files] }, { untilChip: "part-2.bin" },
          { type: "CASE-e2" + (stale ? "s" : "") + " one byte over" }, { snap: "ready" }, { send: true }, { wait: 3000 }, { snap: "after" }]);
        quietPage(r);
        const sends = sendsOf(r);
        if (!CEILING && sends.length === 1) {
          expect(r.hints.budget).toBe(HINT_25);
          await hostUntil(() => users.slice(before).some(u => u.key === sends[0]!.key), 30000);
          return xfail("e (one byte over" + (stale ? ", stale connector" : "") + ")", "sent (" + (sends[0]!.status || "answer still pending at the snapshot") + ") and delivered under the 25 MiB the bridge declares, until #2700's ceiling and clamp");
        }
        expect(r.hints.budget).toBe(HINT_20);
        expect(r.snaps.ready!.chips.find(c => c.name === "part-2.bin")!.error).toBe("part-2.bin: over the 20 MiB limit per message.");
        expect(sends).toEqual([]);
        expect(users.slice(before).filter(u => u.session === AGENT).length).toBe(0);
      } finally { mode.stale = false; }
    });

    test("e: a raw body just under the relay's 28 MiB reaches the bridge and host intact through the connector, and gets their answer", async () => {
      // Three files whose base64 brings the JSON body to MAX_BODY − 1 KiB. Each stays under the host's 10 MiB per file.
      const head = (data: string[]) => JSON.stringify({ op: "send", project: W1, session: AGENT, text: "CASE-e3 raw", requestKey: "raw-e3-" + Date.now(),
        files: data.map((d, i) => ({ name: "raw-" + i + ".bin", mediaType: "application/octet-stream", data: d })) });
      const room = MAX_BODY - 1024 - head(["", "", ""]).length;
      const each = Math.floor(room / 3 / 4) * 3;
      const specs: FileSpec[] = [0, 1, 2].map(i => ({ name: "raw-" + i + ".bin", type: "application/octet-stream", size: each, seed: 40 + i }));
      const body = head(specs.map(s => b64(bytesOf(s))));
      expect(body.length).toBeLessThanOrEqual(MAX_BODY);
      expect(MAX_BODY - body.length).toBeLessThan(2048);
      console.log("e3 body " + body.length + " bytes, MAX_BODY − body = " + (MAX_BODY - body.length) + "; frame ≈ body + envelope, MAX_FRAME " + MAX_FRAME);
      const key = (JSON.parse(body) as { requestKey: string }).requestKey;
      const r = await raw(body);
      // Through the connector intact: the bridge got every file's exact bytes.
      const frame = frames.find(f => f.key === key);
      expect(frame?.files.map(f => f.sha)).toEqual(specs.map(s => sha(bytesOf(s))));
      // The answer is the bridge's or the host's own, never a transport error or the relay's 413.
      expect(r.json?.code).not.toBe("too_large");
      expect(r.status).not.toBeOneOf([502, 503, 504]);
      console.log("e3 answer " + r.status + " " + r.text.slice(0, 160));
      if (r.status >= 200 && r.status < 300) {
        expect(await hostUntil(() => reads.some(x => x.marker === "CASE-e3"), 60000)).toBe(true);
        expect(reads.find(x => x.marker === "CASE-e3")!.files.map(f => f.storedSha)).toEqual(specs.map(s => sha(bytesOf(s))));
      } else expect([r.status, r.json?.code]).toEqual([413, "total_too_large"]);
    });

    test("e: a body just over the relay's 28 MiB gets the relay's 413 on that send: no delivery, no duplicate, no retry loop", async () => {
      const direct = await raw(JSON.stringify({ op: "send", project: W1, session: AGENT, text: "x".repeat(MAX_BODY) }));
      expect([direct.status, direct.json]).toEqual([413, { code: "too_large", error: RELAY_413 }]);
      const before = users.length, framed = frames.length;
      const r = await load([...open("agent"), { pick: [JSON_FILE] }, { untilChip: "settings.json" }, { type: "CASE-e4 inflated" },
        { inflateNextSend: MAX_BODY + 1024 }, { send: true }, { wait: 6000 }, { snap: "after" }]);
      quietPage(r);
      const sends = sendsOf(r);
      expect(sends.map(q => q.status)).toEqual([413]);
      expect(sends[0]!.bytes).toBeGreaterThan(MAX_BODY);
      expect(frames.slice(framed).filter(f => f.op === "send")).toEqual([]);
      expect(users.slice(before).filter(u => u.session === AGENT)).toEqual([]);
      const entry = r.snaps.after!.entries;
      expect(entry.length).toBe(1);
      const shown = entry[0]!.text.includes(RELAY_413) && !/Delivery uncertain/i.test(entry[0]!.text) && !entry[0]!.buttons.some(b => /Retry|Resend/.test(b));
      if (!CEILING && !shown) return xfail("e (relay 413 on the entry)", "the entry reads \"" + entry[0]!.text.slice(0, 120) + "\" with " + JSON.stringify(entry[0]!.buttons) + " until #2700 shows the relay's copy as a refusal");
      expect(shown).toBe(true);
    });

    test("connector: a relay frame near MAX_BODY plus the envelope arrives intact through the real connector", async () => {
      for (const size of [MAX_BODY - 256]) {
        const shell = JSON.stringify({ op: "detail", project: W1, session: AGENT, padding: "" });
        const padding = "q".repeat(size - shell.length);
        const r = await raw(JSON.stringify({ op: "detail", project: W1, session: AGENT, padding }));
        expect(r.status).toBe(200);
        expect(frames.at(-1)!.padding).toBe(padding.length);
        console.log("frame probe: body " + size + " bytes arrived intact (" + (MAX_BODY - size) + " under MAX_BODY)");
      }
    });

    test("g: no private file content in any relay or connector log; the relay logs only the op and its route", () => {
      expect(logs.length).toBeGreaterThan(0);
      for (const l of logs) for (const x of forbidden) expect(l).not.toContain(x);
      for (const l of logs.filter(x => x.startsWith("relay "))) {
        const rec = JSON.parse(l.slice(6)) as Record<string, unknown>;
        expect(Object.keys(rec).every(k => ["ts", "event", "email", "workspace", "op", "connector", "protocol", "reason"].includes(k))).toBe(true);
        expect(l.length).toBeLessThan(600);
      }
      console.log("logs: " + logs.length + " lines; relay events " + [...new Set(logs.filter(l => l.startsWith("relay ")).map(l => JSON.parse(l.slice(6)).event))].join(", "));
    });
  });
}

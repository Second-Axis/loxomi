// The owner's chat on the BUILT hosted app.js (#2627 for #1851, #2281, #1908; Aakash #2622). Builds the
// real hosted bundle from a UI root with REAL node_modules (as hosted-boot.test does), then loads the
// built app.js once per scenario in a FRESH bun process (this file with --page), with happy-dom from the
// UI root, the built app.css in the document, fake Google Identity Services and a fake relay in owner
// mode. Synthetic directory, detail, approvals and events only; nothing leaves the process.
// Checks: the running turn's single inline activity line (Thinking…, a public tool's line, gone at turn
// end; shimmer only without reduced motion; never a disclosure, button, clickable row or sticky/fixed);
// no empty "Waiting on you" panel, a pending approval with its actions; an agent chat with no direct
// messages ("No direct messages yet", no "N queued", composer usable); attaching an image adds no visible
// text but announces it; history in order and one appended reply; Queue-internal events never shown.
// Sign-in, reload restore and 401 → sign-in are hosted-boot.test's cases (this file signs in through the
// GIS callback in one scenario and from a kept token in the others).
// UI root: packages/remote/.test-ui-root when present, else this checkout's apps/factory-ui. Skipped
// (and says so) when that root has no real node_modules: never build against a symlinked one.
//   bun test packages/remote/test/hosted-chat.test.ts
import { existsSync, lstatSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const at = process.argv.indexOf("--page");
if (at >= 0) await page(process.argv.slice(at + 1));
else await suite();

type Ev = Record<string, unknown>;
type Step = {
  wait?: number; snap?: string; type?: string; attach?: number;
  push?: { session: string; event: Ev };
  set?: { running?: Record<string, boolean> };
};
type Scenario = {
  reducedMotion?: boolean; signIn?: boolean;
  sessions: { sessionId: string; running: boolean }[];
  workers: Record<string, unknown>[];
  history: Record<string, Ev[]>;
  details?: Record<string, unknown>;
  approvals?: unknown[];
  steps: Step[];
};
type Line = {
  inPaper: boolean; ancestors: string[]; tag: string; text: string; said: string; cls: string; textCls: string; position: string; inlinePosition: string;
  animation: string; interactive: number; attrs: string[];
};
type Snap = {
  lines: Line[]; visible: string; articles: string[]; expanded: number; details: number; paperButtons: string[];
  approvals: number; approvalButtons: string[]; textarea: string; send: string; status: string; announced: string[];
  html: string;
};
type Run = { snaps: Record<string, Snap>; ops: string[]; errors: string[]; gis: string[] };

// ─── One page load (a fresh bun process) ────────────────────────────────────────────────────────────
async function page([ui, app, css, scenarioFile]: string[]) {
  const sc: Scenario = JSON.parse(readFileSync(scenarioFile!, "utf8"));
  const { GlobalRegistrator } = await import(Bun.resolveSync("@happy-dom/global-registrator", ui!));
  // One consistent fetch/streams implementation, as hosted-boot-run.ts keeps.
  const native = { Response, Request, Headers, ReadableStream, WritableStream, TransformStream, TextEncoder, TextDecoder, TextDecoderStream, AbortController, AbortSignal };
  GlobalRegistrator.register({ url: "https://app.example.test/",
    settings: { device: { prefersReducedMotion: sc.reducedMotion ? "reduce" : "no-preference" } } });
  Object.assign(globalThis, native);

  const errors: string[] = [];
  const original = console.error;
  console.error = (...a: unknown[]) => { errors.push(a.map(String).join(" ").slice(0, 300)); };
  window.addEventListener("error", e => errors.push("error: " + String((e as ErrorEvent).message)));
  window.addEventListener("unhandledrejection", e => errors.push("rejection: " + String((e as PromiseRejectionEvent).reason)));
  process.on("uncaughtException", e => errors.push("uncaught: " + String(e)));

  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const token = b64({ alg: "none" }) + "." + b64({ exp: Math.floor(Date.now() / 1000) + 3600, sub: "fixture-chat" }) + ".fixture";
  if (!sc.signIn) sessionStorage.setItem("loxomi.remote.idToken", token);
  // The built stylesheet, so computed styles (position, the shimmer's animation) come from app.css.
  const style = document.createElement("style");
  style.textContent = readFileSync(css!, "utf8");
  document.head.append(style);
  document.body.innerHTML = '<div id="root"></div>';
  (globalThis as Record<string, unknown>).LOXOMI_REMOTE = Object.freeze({ relayUrl: "https://relay.example.test", clientId: "fixture-client", domain: "example.test" });

  const gis: string[] = [];
  let callback: ((r: { credential?: string }) => void) | undefined;
  (globalThis as Record<string, unknown>).google = { accounts: { id: {
    initialize(o: { callback: typeof callback }) { gis.push("initialize"); callback = o.callback; },
    renderButton() { gis.push("renderButton"); },
    prompt() { gis.push("prompt"); },
    disableAutoSelect() { gis.push("disableAutoSelect"); },
  } } };

  // The fake relay in owner mode: the connector's bridge answers, as the relay passes them through.
  const ops: string[] = [];
  const running: Record<string, boolean> = Object.fromEntries(sc.sessions.map(s => [s.sessionId, s.running]));
  const events: Record<string, Ev[]> = Object.fromEntries(Object.entries(sc.history).map(([k, v]) => [k, [...v]]));
  const streams = new Map<string, Set<ReadableStreamDefaultController<Uint8Array>>>();
  const line = (v: unknown) => new TextEncoder().encode(JSON.stringify(v) + "\n");
  const ME = { email: "owner@example.test", workspaces: [{ id: "ws1", name: "Fixture workspace", online: true }] };
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (!url.startsWith("https://relay.example.test/")) throw new Error("unexpected fetch " + url);
    const path = url.slice("https://relay.example.test".length);
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
    const op = path === "/v1/session" ? "GET /v1/session" : String(body.op);
    ops.push(op + (body.session ? ":" + String(body.session) : ""));
    if (op === "GET /v1/session") return json(200, ME);
    if (op === "session") return json(200, { mode: "owner" });
    if (op === "directory") return json(200, {
      sessions: sc.sessions.map(s => ({ sessionId: s.sessionId, running: running[s.sessionId], role: "owner", events: events[s.sessionId]?.length ?? 0, members: 1, streams: 0 })),
      workers: sc.workers.map(w => ({ ...w, running: running[String(w.agentId)] ?? w.running })) });
    if (op === "detail") return json(200, sc.details?.[String(body.session)] ?? { role: "owner", streams: [], questions: [], approvals: [], choice: null });
    if (op === "approvals") return json(200, { status: "ok", factory: "fixture", approvals: sc.approvals ?? [] });
    if (op === "queued") return json(200, { inputs: [] });   // the composer's listing of this chat's waiting sends
    if (op === "events") {
      const sid = String(body.session), after = String(body.after ?? "");
      let ctrl!: ReadableStreamDefaultController<Uint8Array>;
      const set = streams.get(sid) ?? new Set();
      streams.set(sid, set);
      return new Response(new ReadableStream<Uint8Array>({
        start(c) {
          ctrl = c;
          for (const e of events[sid] ?? []) if (String(e.id) > after) c.enqueue(line({ type: "event", event: e }));
          c.enqueue(line({ type: "live" }));
          set.add(c);
        },
        cancel() { set.delete(ctrl); },
      }), { status: 200, headers: { "content-type": "application/x-ndjson" } });
    }
    return json(503, { error: "Fixture: not answered." });
  }) as typeof fetch;

  const wait = (ms: number) => new Promise(r => setTimeout(r, ms));
  const clean = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();
  function snap(): Snap {
    const root = document.getElementById("root")!;
    const visibleRoot = root.cloneNode(true) as HTMLElement;
    for (const el of visibleRoot.querySelectorAll(".sr-only, style, script")) el.remove();
    const paper = root.querySelector(".paper");
    const textarea = root.querySelector<HTMLTextAreaElement>("textarea");
    const send = root.querySelector<HTMLButtonElement>("button.send");
    return {
      lines: [...root.querySelectorAll<HTMLElement>(".turnActivity, .turnActivityText")].filter(el => el.classList.contains("turnActivity")).map(el => {
        const text = el.querySelector<HTMLElement>(".turnActivityText");
        return { tag: el.tagName.toLowerCase(), text: clean(text?.textContent), said: clean(el.querySelector(".sr-only")?.textContent),
          cls: el.className, textCls: text?.className ?? "", position: getComputedStyle(el).position, inlinePosition: el.style.position,
          // happy-dom evaluates @media and @supports but doesn't expand the animation shorthand, so both are read.
          animation: text ? [getComputedStyle(text).animationName, getComputedStyle(text).animation].filter(Boolean).join(" | ") : "",
          // Where it sits: in the transcript's flow, with no ancestor positioned sticky or fixed.
          inPaper: !!el.closest(".paper"),
          ancestors: (() => { const out: string[] = []; for (let a = el.parentElement; a && a !== root; a = a.parentElement) {
            const p = getComputedStyle(a).position || a.style.position; if (/sticky|fixed/.test(p)) out.push(a.tagName + "." + a.className + ":" + p); } return out; })(),
          interactive: el.querySelectorAll("button, a, summary, details, input, svg, [role=button], [tabindex], [aria-expanded], [onclick]").length,
          attrs: el.getAttributeNames().filter(n => ["tabindex", "aria-expanded", "onclick", "aria-controls", "data-state"].includes(n) || (n === "role" && el.getAttribute(n) === "button")) };
      }),
      visible: clean(visibleRoot.textContent),
      articles: [...(paper?.querySelectorAll("article") ?? [])].map(a => clean(a.textContent)),
      expanded: paper?.querySelectorAll("[aria-expanded]").length ?? -1,
      details: paper?.querySelectorAll("details, summary").length ?? -1,
      paperButtons: [...(paper?.querySelectorAll("button, [role=button]") ?? [])].map(b => clean(b.textContent) || String(b.getAttribute("aria-label"))),
      approvals: root.querySelectorAll(".approvals").length,
      approvalButtons: [...root.querySelectorAll(".approvals button")].map(b => clean(b.textContent)),
      textarea: textarea ? (textarea.disabled ? "disabled" : "enabled") : "missing",
      send: send ? (send.disabled ? "disabled" : "enabled") : "missing",
      status: clean(root.querySelector(".streamStatus")?.textContent),
      announced: [...root.querySelectorAll(".sr-only[aria-live]")].map(el => clean(el.textContent)).filter(Boolean),
      html: paper?.innerHTML ?? "",
    };
  }
  const snaps: Record<string, Snap> = {};
  await import(app!);
  await wait(700);
  if (sc.signIn) {
    if (!callback) errors.push("GIS was never initialised");
    callback?.({ credential: token });
    await wait(900);
  }
  for (const step of sc.steps) {
    if (step.set?.running) Object.assign(running, step.set.running);
    if (step.push) {
      (events[step.push.session] ??= []).push(step.push.event);
      for (const c of streams.get(step.push.session) ?? []) try { c.enqueue(line({ type: "event", event: step.push.event })); } catch { /* closed */ }
    }
    if (step.type !== undefined) {
      const box = document.querySelector<HTMLTextAreaElement>("#root textarea");
      if (!box) errors.push("no composer textarea");
      else {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, step.type);
        box.dispatchEvent(new Event("input", { bubbles: true }));
      }
    }
    if (step.attach) {
      const input = document.querySelector<HTMLInputElement>('#root input[type="file"]');
      if (!input) errors.push("no file input");
      else {
        // A 1×1 PNG, synthetic.
        const png = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="), c => c.charCodeAt(0));
        const files = Array.from({ length: step.attach }, (_, i) => new File([png], "fixture-" + i + ".png", { type: "image/png" }));
        Object.defineProperty(input, "files", { value: files, configurable: true });
        input.dispatchEvent(new Event("change", { bubbles: true }));
      }
    }
    if (step.wait) await wait(step.wait);
    if (step.snap) snaps[step.snap] = snap();
  }
  console.error = original;
  console.log(JSON.stringify({ snaps, ops, errors, gis } satisfies Run));
  await GlobalRegistrator.unregister();
  process.exit(0);
}

// ─── The suite ───────────────────────────────────────────────────────────────────────────────────────
async function suite() {
  const { beforeAll, describe, expect, setDefaultTimeout, test } = await import("bun:test");
  const { scratch } = await import("./tmp");
  const root = join(import.meta.dir, "..", "..", "..");
  const uiFile = join(import.meta.dir, "..", ".test-ui-root");
  const UI = existsSync(uiFile) ? readFileSync(uiFile, "utf8").trim() : join(root, "apps/factory-ui");
  const modules = join(UI, "node_modules");
  const REAL = existsSync(modules) && !lstatSync(modules).isSymbolicLink() && existsSync(join(modules, "@happy-dom/global-registrator"));
  if (!REAL) console.log("SKIP hosted chat: " + modules + " is missing, symlinked or has no happy-dom");

  let dir = "", app = "", css = "";
  beforeAll(() => {
    if (!REAL) return;
    dir = scratch("chat-");
    const p = Bun.spawnSync([process.execPath, join(root, "packages/remote/scripts/bundle-hosted.ts"), UI, join(dir, "out")], { cwd: root });
    if (p.exitCode !== 0) throw new Error("hosted build failed: " + p.stderr.toString());
    app = join(dir, "out", "app.js");
    css = join(dir, "out", "app.css");
    console.log("hosted app.js " + statSync(app).size + " bytes, app.css " + statSync(css).size + " bytes");
  });
  let n = 0;
  function load(sc: Scenario): Run {
    const f = join(dir, "sc-" + ++n + ".json");
    writeFileSync(f, JSON.stringify(sc));
    const p = Bun.spawnSync([process.execPath, import.meta.path, "--page", UI, app, css, f], { cwd: root });
    const out = p.stdout.toString().trim().split("\n").pop()!;
    if (p.exitCode !== 0 || !out?.startsWith("{")) throw new Error("page load failed: " + p.stderr.toString().slice(0, 2000));
    return JSON.parse(out);
  }

  // Synthetic events. Private ones carry sentinels that must never reach the page.
  const SENTINEL = ["SENTINEL_HOSTED_WAKE_5e1", "SENTINEL_HOSTED_REPLY_b72", "SENTINEL_HOSTED_TOOL_c03", "SENTINEL_HOSTED_PEER_9d4"];
  let seq = 0;
  const ev = (session: string, kind: string, payload: unknown, extra: Ev = {}): Ev => ({ sessionId: session, id: "e_" + String(++seq).padStart(5, "0"),
    ts: new Date(1_765_000_000_000 + seq * 1000).toISOString(), kind, payload,
    author: kind === "message.user" ? { kind: "user", id: "owner" } : { kind: "agent", id: "main" }, ...extra });
  const privateTurn = (session: string): Ev[] => [
    ev(session, "message.user", SENTINEL[0] + " Queue task", { author: { kind: "queue", id: "factory" }, internal: true }),
    ev(session, "tool.call", { tool: "factory_task", input: { note: SENTINEL[2] }, callId: "pc1", intent: SENTINEL[2] }, { internal: true }),
    ev(session, "tool.result", { callId: "pc1", output: SENTINEL[2] }, { internal: true }),
    ev(session, "message.agent", SENTINEL[1], { internal: true }),
    ev(session, "turn.completed", { stopReason: "end_turn" }, { internal: true }),
    ev(session, "ext.queue.message", { text: SENTINEL[3] }, { author: { kind: "agent", id: "peer" } }),
  ];
  // A named snapshot, which must exist.
  const snapOf = (r: Run, name: string): Snap => { const s = r.snaps[name]; if (!s) throw new Error("no snapshot " + name); return s; };
  const noSentinel = (r: Run) => { for (const s of Object.values(r.snaps)) for (const x of SENTINEL) expect(s.html + s.visible).not.toContain(x); };
  const agent = (over: Record<string, unknown> = {}) => ({ name: "accounts-ui", agentId: "s_agent", running: true, paused: false, description: "Fixture agent",
    queued: 13, interrupted: 0, failed: 0, mode: "on-demand", intervalMinutes: null, access: "coding", ...over });
  const orchestrator = { name: "orchestrator", agentId: "s_orch", running: false, paused: false, description: "Fixture orchestrator",
    queued: 2, interrupted: 0, failed: 0, mode: "on-demand", intervalMinutes: null, access: "builtin" };

  // The plain chat: three history messages and a private turn, running; a public tool call, the reply
  // (sent twice, as a replay would), then the turn's end.
  const chat = (reducedMotion = false): Scenario => {
    const S = "s_chat";
    const history = [ev(S, "message.user", "Fixture history 1."), ev(S, "message.agent", "Fixture history 2."), ...privateTurn(S), ev(S, "message.user", "Fixture history 3.")];
    const call = ev(S, "tool.call", { tool: "mcp__files__read_file", input: { path: "fixture.txt" }, callId: "c1", intent: "Reading the fixture notes" });
    const result = ev(S, "tool.result", { callId: "c1", output: "fixture" });
    const reply = ev(S, "message.agent", "Fixture reply.");
    return { reducedMotion, sessions: [{ sessionId: S, running: true }], workers: [], history: { [S]: history }, steps: [
      { wait: 600, snap: "thinking" },
      { push: { session: S, event: call }, wait: 400, snap: "tool" },
      { push: { session: S, event: result } },
      { push: { session: S, event: reply } },
      { push: { session: S, event: reply } },
      { push: { session: S, event: ev(S, "turn.completed", { stopReason: "end_turn" }) }, set: { running: { [S]: false } } },
      ...privateTurn(S).map(event => ({ push: { session: S, event } })),
      { wait: 1200, snap: "ended" },
      { wait: 5000, snap: "idle" },
    ] };
  };

  setDefaultTimeout(60_000);
  describe.skipIf(!REAL)("hosted chat (built app.js, owner mode, fresh process per load)", () => {
    test("the built stylesheet: the shimmer only without reduced motion or forced colors, and the line is never sticky or fixed", () => {
      const text = readFileSync(css, "utf8");
      const shimmer = text.match(/@media \(prefers-reduced-motion:no-preference\) and \(forced-colors:none\)\{@supports [^{]*\{\.turnActivity>\.turnActivityText\{[^}]*animation:turnActivityShimmer[^}]*\}/g) ?? [];
      expect(shimmer.length).toBe(1);
      // Every rule that names the line, wherever it is: none positions it sticky or fixed.
      const rules = text.match(/[^{}]*turnActivity[^{}]*\{[^}]*\}/g) ?? [];
      expect(rules.length).toBeGreaterThan(0);
      for (const r of rules) expect(r).not.toMatch(/position:\s*(sticky|fixed)/);
      // No animation outside that media query.
      const outside = text.replace(/@media \(prefers-reduced-motion:no-preference\)[^{]*\{@supports [^{]*\{[^}]*\}\}/g, "");
      expect(outside).not.toMatch(/\.turnActivity[^{]*\{[^}]*animation/);
    });

    test("a running turn: ONE inline Thinking… line, a public tool's single line, gone at turn end; history in order, one reply; nothing private", () => {
      const r = load(chat());
      expect(r.errors).toEqual([]);
      const [thinking, tool, ended, idle] = ["thinking", "tool", "ended", "idle"].map(k => snapOf(r, k)) as [Snap, Snap, Snap, Snap];
      // Thinking…: one line, an inline paragraph in the transcript, the shimmer's class, its animation applied.
      expect(thinking.lines.length).toBe(1);
      const t = thinking.lines[0]!;
      expect(t.tag).toBe("p");
      expect(t.text).toBe("Thinking…");
      expect(t.textCls).toContain("turnActivityText");
      expect(t.animation).toContain("turnActivityShimmer");
      expect(t.position).not.toMatch(/sticky|fixed/);
      expect(t.inlinePosition).toBe("");
      expect(t.inPaper).toBe(true);
      expect(t.ancestors).toEqual([]);
      // Not a disclosure: no button, arrow, details, expanded state or clickable row, in the line or the transcript.
      for (const s of [thinking, tool]) {
        for (const l of s.lines) { expect(l.interactive).toBe(0); expect(l.attrs).toEqual([]); }
        expect(s.expanded).toBe(0);
        expect(s.details).toBe(0);
      }
      // The public tool call replaces it with that tool's single line.
      expect(tool.lines.length).toBe(1);
      expect(tool.lines[0]!.text).toBe("Read file · Reading the fixture notes");
      expect(tool.visible.split("Reading the fixture notes").length - 1).toBe(1);
      expect(tool.visible).not.toContain("Thinking…");
      // The turn's end: no line, the reply once, history in order.
      for (const s of [ended, idle]) {
        expect(s.lines.length).toBe(0);
        expect(s.visible).not.toMatch(/Thinking…|Reading the fixture notes/);
      }
      const order = ["Fixture history 1.", "Fixture history 2.", "Fixture history 3.", "Fixture reply."];
      const at = order.map(x => idle.articles.findIndex(a => a.includes(x)));
      expect(at.every(i => i >= 0)).toBe(true);
      expect([...at].sort((a, b) => a - b)).toEqual(at);
      expect(idle.articles.filter(a => a.includes("Fixture reply.")).length).toBe(1);
      expect(idle.articles.length).toBe(4);
      noSentinel(r);
    });

    test("reduced motion: the same single line and class, with no animation", () => {
      const r = load(chat(true));
      expect(r.errors).toEqual([]);
      const t = r.snaps.thinking!.lines;
      expect(t.length).toBe(1);
      expect(t[0]!.text).toBe("Thinking…");
      expect(t[0]!.textCls).toContain("turnActivityText");
      expect(t[0]!.animation).not.toContain("turnActivityShimmer");
      expect(t[0]!.animation).toMatch(/^(none)?$/);
      noSentinel(r);
    });

    test("an agent chat with no direct messages: \"No direct messages yet\", no \"N queued\", a usable composer; an attached image adds no visible text and is announced", () => {
      const S = "s_agent";
      const r = load({ signIn: true, sessions: [{ sessionId: S, running: true }], workers: [agent()], history: { [S]: privateTurn(S) }, steps: [
        { wait: 600, snap: "empty" },
        { push: { session: S, event: privateTurn(S)[0]! } },
        { type: "Synthetic request for the agent", wait: 400, snap: "typed" },
        { attach: 1, wait: 800, snap: "attached" },
      ] });
      expect(r.errors).toEqual([]);
      expect(r.gis).toContain("initialize");
      const [empty, typed, attached] = ["empty", "typed", "attached"].map(k => snapOf(r, k)) as [Snap, Snap, Snap];
      expect(empty.visible).toContain("No direct messages yet");
      expect(empty.articles).toEqual([]);
      expect(empty.lines.map(l => l.text)).toEqual(["Thinking…"]);
      for (const s of [empty, typed, attached]) expect(s.visible).not.toMatch(/\d+\s*queued/i);
      expect(empty.status).not.toMatch(/queued|13/);
      expect(empty.textarea).toBe("enabled");
      expect(typed.send).toBe("enabled");
      // The image: its thumbnail, no visible "Attached N image(s)", the sr-only announcement.
      expect(attached.visible).not.toMatch(/Attached \d+ images?/);
      expect(attached.announced).toContain("1 image attached");
      expect(attached.send).toBe("enabled");
      noSentinel(r);
    });

    test("approvals: an empty list renders no \"Waiting on you\" panel at all; a pending approval renders with its actions", () => {
      const S = "s_orch";
      const base = { sessions: [{ sessionId: S, running: false }], workers: [orchestrator], history: { [S]: [ev(S, "message.user", "Fixture orchestrator chat.")] },
        steps: [{ wait: 900, snap: "shown" }] };
      const empty = load({ ...base, approvals: [] });
      expect(empty.errors).toEqual([]);
      expect(empty.ops.some(o => o.startsWith("approvals"))).toBe(true);
      expect(empty.snaps.shown!.approvals).toBe(0);
      expect(empty.snaps.shown!.visible).not.toContain("Waiting on you");
      expect(empty.snaps.shown!.articles.length).toBe(1);
      const pending = load({ ...base, approvals: [{ id: "ap_fixture", sessionId: "s_agent", worker: "accounts-ui", tool: "bash", capability: "shell",
        confirmation: false, reason: "Fixture reason for the approval.", task: 12 }] });
      expect(pending.errors).toEqual([]);
      const s = pending.snaps.shown!;
      expect(s.approvals).toBe(1);
      expect(s.visible).toContain("Waiting on you");
      expect(s.visible).toContain("Fixture reason for the approval.");
      expect(s.approvalButtons).toEqual(["Approve", "Deny"]);
    });
  });
}

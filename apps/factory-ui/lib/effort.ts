// One effort choice for both engines: High, XHigh, Max, Ultra Code; XHigh is the default.
// The host owns the setting, the per-engine translation and persistence. This module turns
// what a host reports into one view the menu renders. It never invents a mapping, a support claim or a result.

export const choices = ["high", "xhigh", "max", "ultra"] as const;
export type Choice = (typeof choices)[number];
export const labels: Record<Choice, string> = { high:"High", xhigh:"XHigh", max:"Max", ultra:"Ultra Code" };
export const defaultChoice: Choice = "xhigh";
const engines = { claude:"Claude Code", codex:"Codex" } as const;
type Engine = keyof typeof engines;

export const isChoice = (v: unknown): v is Choice => typeof v === "string" && (choices as readonly string[]).includes(v);

export type ChoiceOption = {
  value: Choice;
  // False only when the host's options list leaves this choice out (shown disabled with the reason).
  offered: boolean;
  reason?: string;
  // What the choice means on each engine, from the host's `sends`. Absent when it's the same name on both.
  subtitle?: string;
};
export type LastTurn = { engine: string; requested: string; sent: string | null; reason?: string };
// scope is what the host said the setting belongs to: an agent (GET /agents) or this chat session
// (GET /session/:id/effort with scope "session"). The UI never infers it.
export type EffortView =
  | { support: "none"; reason: string; scope?: "agent" | "session" }
  | { support: "choice"; scope: "agent" | "session"; value: Choice | null; defaultValue: Choice | null; source: string;
      legacy?: string; options: ChoiceOption[]; lastTurn: LastTurn | null };

const text = (v: unknown, max = 40) => typeof v === "string" && v.length > 0 && v.length <= max ? v : undefined;
export const unsupportedHost = "This host doesn't support effort settings yet";
export const notAnAgent = "Effort settings aren't available for this session";
export const notRunning = "Effort can be changed once this agent is running.";
const engineName = (e: string) => engines[e as Engine] ?? e;

// lastSent: {at, provider, requested, sent: string|null, reason?} | null.
function lastTurn(raw: unknown): LastTurn | null {
  const l = raw as Record<string, unknown> | null | undefined;
  if (!l || typeof l !== "object") return null;
  const engine = text(l.provider), requested = text(l.requested);
  if (!engine || !requested || (l.sent !== null && !text(l.sent))) return null;
  const reason = text(l.reason, 300);
  return { engine, requested, sent: l.sent === null ? null : text(l.sent)!, ...(reason ? { reason } : {}) };
}

// The host's per-engine names for a choice. Ultra Code is xhigh plus orchestration on Claude Code and a
// reasoning level on Codex (#727), so it gets that subtitle, but only when `sends` says exactly that.
function subtitle(value: Choice, sends: Record<string, unknown>): string | undefined {
  const claude = text(sends.claude), codex = text(sends.codex);
  if (value === "ultra" && claude === "ultracode" && codex === "ultra")
    return "Claude: XHigh + Ultracode orchestration · Codex: Ultra reasoning";
  const differs = (Object.keys(engines) as Engine[]).filter(e => text(sends[e]) && sends[e] !== value);
  if (!differs.length) return undefined;
  return differs.map(e => engines[e] + " runs " + (isChoice(sends[e]) ? labels[sends[e] as Choice] : String(sends[e]))).join(" · ");
}

// Old stored settings the host echoes but never sends (agents).
function legacyNote(raw: unknown): string | undefined {
  const l = raw as Record<string, unknown> | null | undefined;
  const parts = l && typeof l === "object"
    ? (["shared", "claude", "codex"] as const).flatMap(k => text(l[k]) ? [(k === "shared" ? "Shared" : engines[k]) + " " + l[k]] : [])
    : [];
  return "Earlier per-engine settings aren't used" + (parts.length ? ": " + parts.join(" · ") : "") + ".";
}

function parseOptions(raw: unknown[]): ChoiceOption[] {
  const listed = new Map<string, Record<string, unknown>>();
  for (const o of raw) if (o && typeof o === "object" && isChoice((o as { value?: unknown }).value))
    listed.set((o as { value: string }).value, o as Record<string, unknown>);
  return choices.map((value): ChoiceOption => {
    const o = listed.get(value);
    if (!o) return { value, offered: false, reason: "Not offered by this host" };
    const s = subtitle(value, (o.sends ?? {}) as Record<string, unknown>);
    return { value, offered: true, ...(s ? { subtitle: s } : {}) };
  });
}

// raw: the agent's `effort` from GET /agents or the PATCH reply; undefined for an older host.
// agent: whether the session is an agent.
export function effortView(raw: unknown, agent = true): EffortView {
  if (!agent) return { support: "none", reason: notAnAgent };
  const r = raw as Record<string, unknown> | null | undefined;
  // A host without `options` (absent, or the per-provider #434 shape) can't store one choice.
  if (!r || typeof r !== "object" || !Array.isArray(r.options)) return { support: "none", reason: unsupportedHost, scope: "agent" };
  // loaded:false: the agent's loop isn't attached, so the host shows the Factory default rather than the
  // agent's own choice and can't change it. Show no level as this agent's, and say when it can change.
  if (r.loaded === false) return { support: "none", reason: notRunning, scope: "agent" };
  const source = text(r.source) ?? "";
  return {
    support: "choice", scope: "agent", value: isChoice(r.value) ? r.value : null,
    defaultValue: isChoice(r.default) ? r.default : defaultChoice, source,
    ...(source === "legacy" ? { legacy: legacyNote(r.legacy) } : {}),
    options: parseOptions(r.options), lastTurn: lastTurn(r.lastSent),
  };
}

// What a legacy plain session still sends, from the host's `current` (#727 rev 23). Never claims unset.
function sessionLegacyNote(r: Record<string, unknown>): string {
  const current = r.current as Record<string, unknown> | null | undefined;
  const sent = current && typeof current === "object"
    ? (Object.keys(engines) as Engine[]).flatMap(e => text(current[e]) ? [engines[e] + " " + current[e]] : []) : [];
  return "Uses an earlier setting" + (sent.length ? ": " + sent.join(" · ") : "") + ". Pick a level to replace it.";
}

// raw: the `effort` of GET or POST /session/:id/effort. Only a view the host marks scope "session" is a chat
// setting; anything else (an agent scope, an older shape, nothing) is not, and gives undefined.
export function sessionEffortView(raw: unknown): EffortView | undefined {
  const r = raw as Record<string, unknown> | null | undefined;
  if (!r || typeof r !== "object" || r.scope !== "session" || !Array.isArray(r.options)) return undefined;
  const source = text(r.source) ?? "";
  // unset: nothing is sent and nothing is shown; no Factory default applies to a plain chat.
  return {
    support: "choice", scope: "session", value: isChoice(r.value) ? r.value : null, defaultValue: null, source,
    // host: started with --effort / SECONDAXIS_EFFORT; value is sent and shows checked, like a saved one.
    ...(source === "legacy" ? { legacy: sessionLegacyNote(r) } : {}),
    options: parseOptions(r.options), lastTurn: lastTurn(r.lastSent),
  };
}

export function currentLabel(view: EffortView) {
  if (view.support === "none" || !view.value) return undefined;
  return labels[view.value] + (view.source === "default" ? " (default)" : "");
}

// The turn-time truth: what the engine was sent, or why it couldn't use the choice (effort_unsupported).
export function lastTurnText(t: LastTurn | null) {
  if (!t) return undefined;
  const label = isChoice(t.requested) ? labels[t.requested] : t.requested;
  if (t.sent === null) return "Last turn on " + engineName(t.engine) + " couldn't use " + label + (t.reason ? ": " + t.reason : ".");
  return "Last turn: " + engineName(t.engine) + " sent " + t.sent;
}

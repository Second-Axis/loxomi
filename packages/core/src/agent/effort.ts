import type { Effort } from "./provider";

// One effort choice per agent, the same for Claude and Codex (#727):
// High, XHigh, Max and Ultra Code. Translation to each engine is internal.
// - Claude Code --effort: low, medium, high, xhigh, max. Availability depends
//   on the model, and Claude Code silently runs an unsupported level as the
//   highest supported level below it (code.claude.com/docs/en/model-config).
//   Ultracode is a Claude Code mode, not a level: `--effort ultracode`
//   (Claude Code 2.1.203 or later) turns on its workflow orchestration and
//   sets the level to xhigh. Ultra Code therefore sends `ultracode` to Claude.
// - Codex turn effort: whatever the selected model advertises in model/list
//   supportedReasoningEfforts, which can include high, xhigh, max and ultra.
//   Ultra Code sends `ultra` to Codex.
// No level is ever clamped: an engine that cannot run the choice refuses the
// turn with EffortUnsupported, and the choice is kept.
export const effortChoices = ["high", "xhigh", "max", "ultra"] as const;
export type EffortChoice = (typeof effortChoices)[number];
export const defaultEffortChoice: EffortChoice = "xhigh";
export const isEffortChoice = (value: unknown): value is EffortChoice =>
  effortChoices.some((choice) => choice === value);

/** What each choice sends, per engine. */
export const effortSends: Record<EffortChoice, { claude: string; codex: string }> = {
  high: { claude: "high", codex: "high" },
  xhigh: { claude: "xhigh", codex: "xhigh" },
  max: { claude: "max", codex: "max" },
  ultra: { claude: "ultracode", codex: "ultra" },
};

/** An engine cannot run the selected choice. The turn ends with this code and
 *  reason; nothing runs at another level and the selection is unchanged. */
export class EffortUnsupported extends Error {
  readonly code = "effort_unsupported" as const;
}

// Levels older hosts stored. They are read as legacy and never sent by agent
// turns; internal callers (the reviewer) may still pass a level directly.
export const effortLevels = {
  shared: ["off", "low", "medium", "high", "xhigh", "max", "ultra"],
  claude: ["low", "medium", "high", "xhigh", "max"],
  codex: ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"],
} as const;

export type EffortSettings = {
  shared?: Effort | "ultra";
  claude?: (typeof effortLevels.claude)[number];
  codex?: (typeof effortLevels.codex)[number];
};

type Scope = keyof EffortSettings;
export type EffortCommand = {
  target?: string;
  scope: Scope;
  value?: string;
};

export const effortUsage = "/effort [@agent|@*] [high|xhigh|max|ultra|default]";

export function parseEffort(input: string): EffortCommand {
  const words = input.trim().split(/\s+/).filter(Boolean);
  if (words[0] === "/effort") words.shift();
  let target: string | undefined;
  if (words[0]?.startsWith("@")) {
    target = words.shift()!.slice(1);
    // "@*" addresses the Factory default and every current agent.
    if (target !== "*" && !/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(target)) throw new Error(effortUsage);
  }
  const value = words.shift()?.toLowerCase();
  if (value === "claude" || value === "codex")
    throw new Error("Effort is one setting for Claude and Codex. Choose high, xhigh, max, ultra or default. " + effortUsage);
  if (words.length) throw new Error(effortUsage);
  if (value && value !== "default" && !isEffortChoice(value))
    throw new Error("Choose high, xhigh, max, ultra or default. " + effortUsage);
  return { ...(target ? { target } : {}), scope: "shared", ...(value ? { value } : {}) };
}

export function validEffortSettings(value: unknown): value is EffortSettings {
  return !!value && typeof value === "object" && !Array.isArray(value) &&
    Object.entries(value).every(([k, v]) =>
      (k === "shared" || k === "claude" || k === "codex") && effortLevels[k].some((level) => level === v));
}

// A choice replaces the whole setting, including older per-provider keys;
// "default" clears it. Keep snapshots immutable for in-flight turns.
export function updateEffort(current: EffortSettings, command: EffortCommand): EffortSettings {
  const { scope, value } = command;
  if (!value) return current;
  if (scope === "shared") return value === "default" ? {} : { shared: value as NonNullable<EffortSettings["shared"]> };
  const next = { ...current };
  if (value === "default") delete next[scope];
  else return { ...next, [scope]: value };
  return next;
}

/** The single effective choice for an agent. An exact stored choice is the
 *  agent's own; nothing stored uses the fallback (the Factory default); any
 *  other stored value (old levels or per-provider overrides) is legacy and
 *  resolves to xhigh, echoing the old value without ever sending it. */
export function effortChoice(settings: EffortSettings | undefined, fallback: EffortChoice = defaultEffortChoice):
  { value: EffortChoice; source: "agent" | "default" | "legacy"; legacy?: EffortSettings } {
  const keys = settings ? Object.keys(settings) : [];
  if (!settings || keys.length === 0) return { value: fallback, source: "default" };
  if (keys.length === 1 && isEffortChoice(settings.shared)) return { value: settings.shared, source: "agent" };
  return { value: defaultEffortChoice, source: "legacy", legacy: { ...settings } };
}

/** The owner's Factory-wide choice applied to one agent ("/effort @* <choice>").
 *  It is the newest selection, so it replaces whatever the agent had; the
 *  replaced value is returned and recorded, never dropped silently. A later
 *  selection for the agent replaces it in turn. */
export function adoptEffortDefault(current: EffortSettings, choice: EffortChoice) {
  const settings: EffortSettings = { shared: choice };
  const changed = !(Object.keys(current).length === 1 && current.shared === choice);
  return { settings, changed, ...(changed && Object.keys(current).length ? { replaced: { ...current } } : {}) };
}

// Resolve only when the engine for an attempt is known. The portable "off"
// leaves Claude Code's flag unset. Codex has an explicit none setting. Every
// other shared level keeps its exact name for both providers.
export function nativeEffort(settings: EffortSettings): { claude?: string; codex?: string } {
  const base = settings.shared;
  if (base === "ultra") return { claude: settings.claude ?? effortSends.ultra.claude, codex: settings.codex ?? effortSends.ultra.codex };
  const claude = settings.claude ?? (base === "off" ? undefined : base);
  const codex = settings.codex ?? (base === "off" ? "none" : base);
  return { ...(claude ? { claude } : {}), ...(codex ? { codex } : {}) };
}

export function describeEffort(settings: EffortSettings, changed: boolean): string {
  const effective = nativeEffort(settings);
  // A session with nothing set sends no level: say so rather than name one.
  const summary = !effective.claude && !effective.codex ? "No effort level is sent; Claude and Codex use their provider default"
    : `Claude ${effective.claude ?? "default"} · Codex ${effective.codex ?? "default"}`;
  return changed ? summary + " · from the next turn" :
    summary + "\n" + effortUsage + "\nOne choice for both engines: high, xhigh, max, ultra (Ultra Code: " +
    "Claude ultracode, i.e. xhigh with workflow orchestration; Codex ultra where the model offers it).";
}

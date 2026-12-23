import { savedModels, type AutoStep, type ModelOption } from "./protocol";

// The composer's Model menu (task 168). Each entry and the closed pill name the real model; the description is
// the exact ID the engine is given and the engine that runs it. Auto names what it runs on this host, as the
// host reports it. An older host lists nothing, so its five saved values are named from savedModels.
export type ModelMenuChoice = { value: string; label: string; description: string };

const engine = (provider?: AutoStep["provider"]) => provider === "claude" ? "Claude Code" : provider === "codex" ? "Codex" : "";
const runs = (s: AutoStep) => (s.id ? s.name + " (" + s.id + ")" : s.name) + (s.engineDefault && s.id ? ", " + engine(s.provider) + "'s default" : "");

export function autoChoice(auto?: AutoStep[]): Omit<ModelMenuChoice, "value"> {
  const [first, ...rest] = auto ?? [];
  if (!first) return { label: "Auto", description: "This host's routing and fallbacks." };
  return {
    label: "Auto · " + first.name,
    description: "Runs " + runs(first) + (rest.length
      ? ", or " + rest.map(runs).join(", then ") + " when " + engine(first.provider) + " has no capacity."
      : " on this host."),
  };
}

export function modelMenu(current: string | null | undefined, models?: ModelOption[], auto?: AutoStep[]): ModelMenuChoice[] {
  const list = models?.length ? models : savedModels;
  const out = list.map((m): ModelMenuChoice => m.value === "auto"
    ? { value: m.value, ...autoChoice(auto) }
    : { value: m.value, label: m.name, description: [m.id, engine(m.provider)].filter(Boolean).join(" · ") });
  // A value the list doesn't name still shows as the current choice.
  if (current && !out.some(c => c.value === current)) out.push({ value: current, label: current, description: "" });
  return out;
}

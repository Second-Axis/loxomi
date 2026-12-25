import type { Engine, LedgerLike, ModelOptions, ModelPlanStep, Principal, Routing, SessionEngine, TurnFor } from "@secondaxis/core";
import { claudeName, claudeVersion, discovered } from "./modelCatalog";

// Keep the picker and the server's accepted names in sync. Never pass
// arbitrary slash-command text to a child process or a shared ledger.
// `arg` is the value saved and sent; `name` is the model's real name and `id` the exact model ID the engine gets.
export type ModelChoice = { arg: string; name: string; summary: string; provider?: Engine; id?: string };

const entry = (provider: Engine, id: string, name: string, arg = id): ModelChoice =>
  ({ arg, name, summary: name + " · " + id, provider, id });

const AUTO: ModelChoice = { arg: "auto", name: "Auto", summary: "Auto · use this host's routing and fallbacks" };
// Chats, team definitions and the team template save these values, so they are always offered and always mean
// the same model. Claude Opus 5.6 is the template's default (task 205), so a host whose Claude Code doesn't list it
// yet still accepts it. A name without a version is never saved: see newest().
export const savedChoices: ModelChoice[] = [
  AUTO,
  entry("codex", "gpt-6.3-astra", "GPT-6.3-Astra", "astra-6.3"),
  entry("codex", "gpt-6.2-astra", "GPT-6.2-Astra", "astra-6.2"),
  entry("codex", "gpt-6.2-sol", "GPT-6.2-Sol", "sol-6.2"),
  entry("claude", "claude-opus-5-5", "Claude Opus 5.5"),
  entry("claude", "claude-opus-5-6", "Claude Opus 5.6"),
];
// Offered for an engine that has not reported its own list on this host (modelCatalog.ts).
export const fallbackChoices: ModelChoice[] = [
  entry("claude", "claude-opus-5-6", "Claude Opus 5.6"),
  entry("claude", "claude-fable-5-2", "Claude Fable 5.2"),
];

/** Every choice this host offers: Auto, then each engine's models in its own order (what it reported, else the
 *  fallback list), then any saved choice it no longer lists. One entry per model ID. */
export function modelChoices(): ModelChoice[] {
  const out: ModelChoice[] = [AUTO];
  for (const provider of ["claude", "codex"] as const) {
    const listed = discovered(provider);
    const saved = savedChoices.filter((c) => c.provider === provider);
    const found = listed
      ? listed.map((m) => {
        const kept = saved.find((c) => c.id === m.id);
        return kept ? { ...kept, name: m.name, summary: m.name + " · " + m.id } : entry(provider, m.id, m.name);
      })
      : fallbackChoices.filter((c) => c.provider === provider);
    for (const c of [...found, ...saved]) if (!out.some((o) => o.id === c.id)) out.push(c);
  }
  return out;
}

/** What a Claude name without a version means, such as "opus": the newest model of that family this host knows. Only
 *  this decides it, for a chat, a team, a file written by hand and the model that Auto uses. */
function newest(family: string) {
  const version = (c: ModelChoice) => c.provider === "claude" && c.id ? claudeVersion(c.id) : undefined;
  return modelChoices().filter((c) => version(c)?.family === family)
    .sort((a, b) => version(b)!.major - version(a)!.major || version(b)!.minor - version(a)!.minor)[0];
}

/** The model ID for a configured Claude model. A name this host can't place goes to Claude Code as it is. */
export const claudeModelId = (name: string) => newest(name.trim().toLowerCase())?.id ?? name;

export function modelChoice(name: string): ModelChoice {
  const key = name.trim().toLowerCase();
  const choice = modelChoices().find((m) => m.arg === key || m.id === key) ?? newest(key);
  if (!choice) throw new Error("Unknown model. Use /model to see the available choices.");
  return choice;
}

const SAVED_ID = /^(claude|gpt)-[a-z0-9][a-z0-9._-]{0,72}$/;
/** A value read back from a ledger or team definition. It was checked when it was saved, so a model the
 *  engine's list has since dropped still runs as that exact ID rather than failing the chat. */
export function savedChoice(name: string): ModelChoice {
  try {
    return modelChoice(name);
  } catch (error) {
    const id = name.trim().toLowerCase();
    if (!SAVED_ID.test(id)) throw error;
    return id.startsWith("claude-") ? entry("claude", id, claudeName(id)) : entry("codex", id, id);
  }
}

/** A choice read back from a chat. Until task 1427 the menu saved its entry "Claude Opus 5.5" as "opus", so a chat
 *  with that value keeps the model that was picked by its full name. New choices are saved with their version. */
export const chatChoice = (value: string) => savedChoice(value === "opus" ? "claude-opus-5-5" : value);

/** The exact model of such a choice, for a status line. */
export function chatModel(value: string) {
  try {
    const choice = chatChoice(value);
    return choice.id ?? choice.arg;
  } catch { return value; }
}

export function modelRoute(route: Routing, choice: ModelChoice): Routing {
  if (!choice.provider) return route;
  if (route.only && route.only !== choice.provider)
    throw new Error("This host is restricted to " + route.only + ".");
  return { ...route, only: choice.provider };
}

/** The real name of a model ID this host knows, else the ID. */
export function modelName(provider: Engine, id: string) {
  return modelChoices().find((c) => c.provider === provider && c.id === id)?.name ?? (provider === "claude" ? claudeName(id) : id);
}

// Resolve the override from this branch at the start of a turn. A running
// attempt, including its approval queue and failover, keeps its own engine.
// `plan` says what Auto runs on this host: each engine it may use, in routing order, with its model.
// `defaultModel` may be read again at each turn: a team's re-picked models apply without a restart.
// `held` says which engines a teammate has an account for. Their turn, and agent work delegated from it, runs only on
// that account, so an agent set to a model of another engine runs their turn on Auto. The agent's setting is unchanged.
export function switchable(owner: string, build: (choice: ModelChoice) => SessionEngine, defaultModel: string | (() => string) = "auto",
  plan?: () => ModelPlanStep[], held?: (who: Principal) => Engine[]): SessionEngine {
  // Factory defaults are configuration. Only an explicit owner choice belongs in the ledger.
  const fallback = () => savedChoice(typeof defaultModel === "function" ? defaultModel() : defaultModel);
  fallback(); // An invalid default still fails when the session is set up.
  const automatic = build(modelChoice("auto"));
  const read = (ledger: LedgerLike, sessionId: string) => {
    const event = ledger
      .branch(sessionId)
      .reverse()
      .find((e) => e.kind === "ext.engine.preference" && e.author.kind === "user" && e.author.id === owner);
    return event ? chatChoice((event.payload as { choice: string }).choice) : fallback();
  };
  /** The model a turn for this person runs on. Undefined: Auto, also when they have no account for the one chosen here. */
  const modelFor = ({ ledger, sessionId, author, initiator }: TurnFor) => {
    const choice = read(ledger, sessionId), who = author.kind === "user" ? author : initiator;
    const engines = choice.provider && who && who.id !== owner ? held?.(who) : undefined;
    return choice.provider && (!engines?.length || engines.includes(choice.provider)) ? choice : undefined;
  };
  const engineFor = (at: TurnFor) => { const choice = modelFor(at); return choice ? build(choice) : automatic; };
  return {
    id: automatic.id,
    authorize: (author) => automatic.authorize?.(author) ?? false,
    sessionModel(ledger, sessionId, value) {
      const prior = read(ledger, sessionId);
      if (value === undefined) return prior.arg;
      const next = modelChoice(value);
      if (next.provider) build(next); // Check host restrictions before persisting.
      if (prior.arg !== next.arg)
        ledger.append(sessionId, {
          kind: "ext.engine.preference",
          author: { kind: "user", id: owner },
          payload: { choice: next.arg },
        });
      return next.arg;
    },
    modelOptions(ledger, sessionId): ModelOptions {
      const current = read(ledger, sessionId);
      const choices = modelChoices();
      if (!choices.some((c) => c.arg === current.arg)) choices.push(current);
      return {
        choices: choices.map((c) => ({ value: c.arg, name: c.name, ...(c.provider ? { provider: c.provider } : {}), ...(c.id ? { id: c.id } : {}) })),
        ...(plan ? { auto: plan() } : {}),
      };
    },
    room: (at) => engineFor(at).room?.(at),
    roomKey: (at) => (modelFor(at)?.arg ?? "") + (automatic.roomKey?.(at) ?? ""),
    run: (request) => engineFor(request).run(request),
  };
}

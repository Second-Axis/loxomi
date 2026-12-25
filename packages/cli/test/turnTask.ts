import { TURN_LABEL, type TurnFacts } from "@secondaxis/core";

/** What LM's own line says about a turn. It is the first line of the input, or nowhere. */
export const turnFacts = (t: { prompt: string }): TurnFacts & { closed?: number[]; more?: number } =>
  t.prompt.startsWith(TURN_LABEL) ? JSON.parse(t.prompt.slice(TURN_LABEL.length).split("\n")[0]!) : {};
/** The shared queue task that the turn delivers, or NaN. */
export const turnTask = (t: { prompt: string }) => turnFacts(t).task ?? NaN;

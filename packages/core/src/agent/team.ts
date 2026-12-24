/** The people in the project and their open work, as a turn starts with them (factory/teamWork.ts writes the text).
 *  The host appends it as ledger kind TEAM_NOW with a system author and internal: true. It holds other people's
 *  words as labelled data. It is never message.user and never part of the instructions. */
export const TEAM_NOW = "ext.team.now";
/** Undefined where one person works alone. */
export type TeamReader = () => string | undefined;
export const teamNowOf = (event: { kind: string; payload: unknown }): string | undefined =>
  event.kind === TEAM_NOW && typeof event.payload === "string" ? event.payload : undefined;

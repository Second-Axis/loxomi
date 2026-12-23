// The command that help, usage and error text tell the user to type (task 306).
// A README install puts only `lm` on PATH, so text names the command the user
// actually ran, or `lm` when that is unknown.
import { basename } from "node:path";

/** Names the README link and the `package.json` bin links carry. */
const ALIASES = new Set(["lm", "loxomi", "secondaxis", "sah"]);
/** A name or path that pastes back into a shell unquoted. */
const SAFE = /^[\w@%+=:,./~-]{1,256}$/;

/**
 * The command as the user invoked it, else `lm`.
 * - `LOXOMI_COMMAND` comes from the `loxomi` launcher: the PATH name (`lm`)
 *   when that name finds the launcher, else the path the user ran (`./loxomi`).
 * - `_` is the program path the shell ran. It names a Bun bin link
 *   (`secondaxis`), which Bun resolves out of `process.argv`.
 */
export function resolveCommandName(env: Record<string, string | undefined>): string {
  const launched = env.LOXOMI_COMMAND;
  if (launched && SAFE.test(launched)) return launched;
  const ran = env._ ? basename(env._) : "";
  return ALIASES.has(ran) ? ran : "lm";
}

/** Resolved once at startup. The launcher's variable is then dropped so agents
 *  and tools this process starts never inherit a name they were not run by. */
export const CLI = resolveCommandName(process.env);
delete process.env.LOXOMI_COMMAND;

/** For a command line the user passes to a teammate. A path such as `./loxomi`
 *  or `/Users/me/…/loxomi` only works here, so others get `lm`. */
export const SHARED_CLI = CLI.includes("/") ? "lm" : CLI;

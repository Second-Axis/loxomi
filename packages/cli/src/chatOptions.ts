// The options of a chat, for `lm` without a command.
/** Each takes a value. */
const VALUED = new Set(["--workspace", "--user", "--effort", "--session", "--mode", "--prefer", "--tags", "--account", "--claude-model", "--codex-model"]);
/** A session may follow. */
const PLAIN = new Set(["-c", "--continue"]);

/** The first option that a chat doesn't have, such as a typing error. With one, no chat may start: it costs money. */
export function unknownChatOption(args: string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith("-") || PLAIN.has(arg)) continue;
    if (!VALUED.has(arg)) return arg;
    if (!args[i + 1]?.startsWith("-")) i++;
  }
  return undefined;
}

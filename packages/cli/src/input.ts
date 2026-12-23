// One stdin reader for the whole process.
//
// Bun's `console` async-iterator can only be consumed once: calling
// `prompt()` or opening a second `for await (const line of console)` after
// the first one has started silently yields nothing. Setup prompts and the
// chat REPL therefore have to share a single iterator, which is what this
// module owns.

import { clearAbove, closeDock, printAbove, refreshPrompt, readLineRaw, type EditorOpts } from "./lineEditor";

export { clearAbove, closeDock, printAbove, refreshPrompt };

let iterator: AsyncIterator<string> | null = null;

function lines(): AsyncIterator<string> {
  if (!iterator) {
    iterator = (console as unknown as AsyncIterable<string>)[Symbol.asyncIterator]();
  }
  return iterator;
}

const isInteractive = () => Boolean(process.stdin.isTTY);

/**
 * Next line from stdin, or null at EOF.
 *
 * On a TTY this runs the raw-mode editor, which is what makes live hints
 * possible. Piped stdin falls back to the line iterator — the two must never
 * be mixed within a process, so every read goes through here.
 */
export async function readLine(editor?: Omit<EditorOpts, "prompt"> & { prompt?: string }): Promise<string | null> {
  if (isInteractive()) {
    return readLineRaw({ prompt: editor?.prompt ?? "", ...editor });
  }
  if (editor?.prompt) process.stdout.write(editor.prompt);
  const { value, done } = await lines().next();
  return done ? null : String(value);
}

/**
 * Every remaining line — the REPL loop. `editor` supplies the prompt and the
 * live hint block; it is re-evaluated for each line so the prompt can change
 * (e.g. when attach switches streams).
 */
export async function* readLines(
  editor?: () => Omit<EditorOpts, "prompt"> & { prompt: string },
): AsyncGenerator<string> {
  while (true) {
    const line = await readLine(editor?.());
    if (line === null) return;
    yield line;
  }
}

/** A question with an optional default. EOF answers with the default. */
export async function ask(question: string, fallback = ""): Promise<string> {
  const prompt = fallback ? `${question} [${fallback}] ` : `${question} `;
  const line = await readLine({ prompt });
  if (line === null) {
    process.stdout.write("\n");
    return fallback;
  }
  const text = line.trim();
  return text.length > 0 ? text : fallback;
}

/** Ask until the answer is non-empty — for values with no sane default. */
export async function askRequired(question: string): Promise<string> {
  for (;;) {
    const answer = await ask(question);
    if (answer.length > 0) return answer;
    process.stdout.write("  (required)\n");
  }
}

export interface Choice<T> {
  value: T;
  label: string;
  hint?: string;
}

/**
 * A numbered menu. Renders through the caller's formatter so this module
 * stays free of colour handling.
 */
export async function choose<T>(
  question: string,
  choices: Choice<T>[],
  render: (line: string, kind: "question" | "option" | "hint") => string = (l) => l,
): Promise<T> {
  console.log(render(question, "question"));
  choices.forEach((choice, i) => {
    console.log(render(`  ${i + 1}. ${choice.label}`, "option"));
    if (choice.hint) console.log(render(`     ${choice.hint}`, "hint"));
  });
  for (;;) {
    const answer = await ask("  choose", "1");
    const index = Number(answer) - 1;
    if (Number.isInteger(index) && index >= 0 && index < choices.length) {
      return choices[index]!.value;
    }
    console.log(render(`  enter 1-${choices.length}`, "hint"));
  }
}

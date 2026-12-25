import * as input from "./input";
import type { EditorOpts } from "./lineEditor";
import { chatChoice, modelChoices, savedChoice } from "./models";
import * as ui from "./ui";

// Each row names the model and its exact ID. Typing matches the saved value, the ID or the name.
export function modelRows(current: string, query: string) {
  const prefix = query.trim().toLowerCase();
  return modelChoices()
    .filter((m) => m.arg.startsWith(prefix) || m.id?.startsWith(prefix) || m.name.toLowerCase().startsWith(prefix)
      || m.name.toLowerCase().replace(/^claude /, "").startsWith(prefix))
    .map((m) => ({
      text:
        (m.arg === current ? ui.paint("● ", ui.c.teal) : "  ") +
        ui.paint(m.name.padEnd(18), ui.c.bold) +
        ui.paint(m.id ?? "this host's routing and fallbacks", ui.c.gray),
      value: m.arg,
      submit: true,
    }));
}

export async function pickModel(
  arg: string,
  access: (name?: string) => string | Promise<string>,
  editor: () => EditorOpts,
) {
  try {
    let name = arg;
    if (!name) {
      // An attached host may list models this CLI has not seen, so its answer is read as a saved value. An older host
      // answers "opus" for Claude Opus 5.5.
      const current = chatChoice(await access()).arg;
      if (!process.stdin.isTTY) {
        console.log(
          modelRows(current, "")
            .map((row) => row.text)
            .join("\n"),
        );
        return;
      }
      const { approval, decide, footer } = editor();
      const answer = await input.readLine({
        prompt: ui.paint("Model › ", ui.c.teal, ui.c.bold),
        hint: (buffer) => modelRows(current, buffer),
        status: () => "  ↑↓ choose   Enter select   Esc cancel",
        cancelOnEscape: true,
        ...(approval ? { approval } : {}),
        ...(decide ? { decide } : {}),
        ...(footer ? { footer } : {}),
      });
      if (!answer?.trim()) return;
      name = answer.trim();
    }
    const chosen = chatChoice(await access(savedChoice(name).arg));
    console.log(ui.metaLine(ui.symbols.ok, `${chosen.summary} · next turn in this conversation`, ui.c.teal));
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not select a model.";
    console.log(
      ui.errorLine(
        message.startsWith("404:")
          ? "This host needs a restart. Detach, then run lm agents stop && lm agents start."
          : ui.safeText(message),
      ),
    );
  }
}

import { expect, spyOn, test } from "bun:test";
import { applyEdit, matchEdit, readLineRaw, wordLeft, wordRight } from "../src/lineEditor";

const at = (text: string) => ({ buffer: text.replace("|", ""), cursor: text.indexOf("|") });
const show = (r: { buffer: string; cursor: number }) => r.buffer.slice(0, r.cursor) + "|" + r.buffer.slice(r.cursor);
const edit = (action: Parameters<typeof applyEdit>[0], text: string) => {
  const { buffer, cursor } = at(text);
  return show(applyEdit(action, buffer, cursor));
};

test("Command+Backspace deletes only the current logical line of a multiline draft", () => {
  expect(edit("deleteLine", "one\ntw|o\nthree")).toBe("one\n|\nthree");
  // A second press removes the now-empty line and keeps both neighbours.
  expect(edit("deleteLine", "one\n|\nthree")).toBe("one|\nthree");
  expect(edit("deleteLine", "|\nnext")).toBe("|next");
  expect(edit("deleteLine", "single lin|e")).toBe("|");
  expect(edit("deleteLine", "|")).toBe("|");
});

test("Option+Backspace deletes the previous word, Unicode included", () => {
  expect(edit("deleteWordLeft", "hello wörld|")).toBe("hello |");
  expect(edit("deleteWordLeft", "hello wörld  |")).toBe("hello |");
  expect(edit("deleteWordLeft", "fix the Ünïcödé|")).toBe("fix the |");
  expect(edit("deleteWordLeft", "keep 👍🏽 emo|ji")).toBe("keep 👍🏽 |ji");
  expect(edit("deleteWordRight", "a |big word")).toBe("a | word");
  expect(edit("killToEnd", "ab|cd\nnext")).toBe("ab|\nnext");
});

test("word and line navigation stay on grapheme and logical-line boundaries", () => {
  expect(wordLeft("alpha beta", 8)).toBe(6);
  expect(wordRight("alpha beta", 0)).toBe(5);
  expect(edit("lineStart", "one\ntw|o")).toBe("one\n|two");
  expect(edit("lineEnd", "o|ne\ntwo")).toBe("one|\ntwo");
  expect(edit("wordLeft", "naïve café|")).toBe("naïve |café");
});

test("the sequences real terminals send map to the right action", () => {
  const cases: Array<[string, string]> = [
    ["\x15", "deleteLine"], // iTerm2 Natural Text Editing / Ghostty Cmd+Backspace, Ctrl+U
    ["\x1b[127;9u", "deleteLine"], // kitty keyboard protocol Super+Backspace
    ["\x1b\x7f", "deleteWordLeft"], // Option as Meta + Backspace
    ["\x17", "deleteWordLeft"], // Ctrl+W
    ["\x1b[127;3u", "deleteWordLeft"],
    ["\x1bb", "wordLeft"], ["\x1bf", "wordRight"],
    ["\x1b[1;3D", "wordLeft"], ["\x1b[1;5C", "wordRight"], ["\x1b[1;9D", "wordLeft"], ["\x1b\x1b[C", "wordRight"],
    ["\x01", "lineStart"], ["\x05", "lineEnd"], ["\x1b[H", "lineStart"], ["\x1bOF", "lineEnd"],
    ["\x1bd", "deleteWordRight"], ["\x0b", "killToEnd"],
  ];
  for (const [seq, action] of cases) expect([seq, matchEdit(seq + "tail")?.[1]]).toEqual([seq, action as never]);
  // Plain keys are not editing chords.
  for (const seq of ["\x7f", "\b", "\x1b", "\x1b[D", "\x1b[200~", "b"]) expect(matchEdit(seq)).toBeUndefined();
});

test("through the live editor: chords edit one line while Backspace, paste, history-free Enter and Esc still work", async () => {
  let stops = 0;
  const muted = spyOn(process.stdout, "write").mockImplementation(() => true);
  try {
    const line = readLineRaw({ prompt: "", onEscape: () => { stops++; } });
    const key = (chunk: string) => process.stdin.emit("data", chunk);
    key("keep this\nsecond line here");
    key("\x1b\x7f"); // Option+Backspace → "second line "
    key("\x7f"); // ordinary Backspace → "second line"
    key("\x1bb"); // Option+Left → before "line"
    key("big ");
    key("\x05"); // end of this line
    key("\x1b[200~ pasted\x1b[201~");
    key("\x1b");
    await Bun.sleep(60); // lone Esc settles and interrupts
    key("\x1b[127;9u\n"); // kitty Cmd+Backspace clears "second big line pasted", then a new line
    key("third ✓");
    key("\x01\x1b[1;3C\x15"); // Cmd+Left, Option+Right, Cmd+Backspace (as Ctrl+U)
    key("done\r");
    expect(await line).toBe("keep this\n\ndone");
    expect(stops).toBe(1);
  } finally {
    muted.mockRestore();
  }
});

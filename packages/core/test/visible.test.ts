import { expect, test } from "bun:test";
import { hiddenCharacter, visibleText } from "../src";

test("characters that can't be seen are named and written out, and ordinary text stays as it is", () => {
  const swap = "\u2067\u2066PROD\u2069 to \u2066STAGING\u2069\u2069";
  expect(visibleText("copy " + swap)).toBe("copy [U+2067][U+2066]PROD[U+2069] to [U+2066]STAGING[U+2069][U+2069]");
  for (const [text, name] of [["a\u202Eb", "U+202E (right-to-left override)"], ["ma\u200Bin", "U+200B (zero-width space)"], ["x\u001b[8m", "U+001B (escape)"], ["test\b", "U+0008 (backspace)"],
    ["a\rb", "U+000D (carriage return)"], ["\u{E0061}", "U+E0061"], ["\u3164", "U+3164"], ["\u2028", "U+2028 (line separator)"], ["\u0085", "U+0085"], ["\u2800", "U+2800"], ["\ud800", "U+D800"]] as const) {
    expect(hiddenCharacter(text)).toBe(name);
    expect(hiddenCharacter(visibleText(text))).toBeUndefined();
  }
  for (const text of ["", "Merge pull request 12.\n\tThen deploy\u00a0it", "Größe, 日本語, שלום, سلام, 🚀, it\u2019s \u201cfine\u201d", "a\u0301"])
    expect([hiddenCharacter(text), visibleText(text)]).toEqual([undefined, text]);
  expect(visibleText("one\r\ntwo")).toBe("one\ntwo");
});

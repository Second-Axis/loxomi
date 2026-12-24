// Text that a person approves must read as it is. Some characters can't be
// seen, or change the order in which the others are drawn.

/** Direction marks, zero-width and other characters that draw nothing (Unicode's
 *  default ignorables), line and paragraph separators, annotation marks, the
 *  blank Braille cell, half characters, and controls except a line break and a tab. */
const HIDDEN = String.raw`[\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}\p{Cs}\uFFF9-\uFFFB\u2800]|(?![\t\n])\p{Cc}`;
const first = new RegExp(HIDDEN, "u"), every = new RegExp(HIDDEN, "gu");
const NAMES: Record<number, string> = {
  0x00: "null", 0x08: "backspace", 0x0d: "carriage return", 0x1b: "escape", 0x7f: "delete", 0xad: "soft hyphen",
  0x200b: "zero-width space", 0x200c: "zero-width non-joiner", 0x200d: "zero-width joiner", 0x200e: "left-to-right mark", 0x200f: "right-to-left mark",
  0x2028: "line separator", 0x2029: "paragraph separator", 0x202a: "left-to-right embedding", 0x202b: "right-to-left embedding", 0x202c: "end of a direction change",
  0x202d: "left-to-right override", 0x202e: "right-to-left override", 0x2060: "word joiner", 0x2066: "left-to-right isolate", 0x2067: "right-to-left isolate",
  0x2068: "first strong isolate", 0x2069: "end of a direction isolate", 0xfe0f: "emoji variation selector", 0xfeff: "byte order mark",
};
const code = (char: string) => "U+" + char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0");
/** One kind of line break, so that a file written on Windows stays readable. */
const breaks = (text: string) => text.replace(/\r\n/g, "\n");

/** The first character in a text that a reader can't see, by its code and name. */
export function hiddenCharacter(text: string): string | undefined {
  const char = first.exec(breaks(text))?.[0];
  return char && code(char) + (NAMES[char.codePointAt(0)!] ? " (" + NAMES[char.codePointAt(0)!] + ")" : "");
}
/** The text with every such character written out as its code, such as [U+202E]. */
export const visibleText = (text: string) => breaks(text).replace(every, (char) => "[" + code(char) + "]");

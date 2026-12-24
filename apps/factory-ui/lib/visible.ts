// Characters that can't be seen, or that change the order of the others, written out as their code, such as [U+202E].
// The same set as packages/core/src/policy/visible.ts; tests/visible.test.ts compares the two.
const HIDDEN = String.raw`[\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}\p{Cs}\uFFF9-\uFFFB\u2800]|(?![\t\n])\p{Cc}`;
const every = new RegExp(HIDDEN, "gu");
export const visibleText = (text:string) => text.replace(/\r\n/g, "\n").replace(every, c => "[U+" + c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0") + "]");

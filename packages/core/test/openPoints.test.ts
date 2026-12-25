import { expect, test } from "bun:test";
import { alike, openPoints } from "../src/factory/openPoints";

test("what a result leaves open: under the headings that reports use, and in sentences that say so", () => {
  expect(openPoints("The export works. 5 tests pass.\n\nNoticed: invoice totals are rounded twice.")).toEqual(["invoice totals are rounded twice."]);
  expect(openPoints("Done.\n\n**Not done, not asked for:**\n- No guard against formulas in names.\n- The page has no button for it yet.\n\nUndo: delete src/export.ts.\n"))
    .toEqual(["No guard against formulas in names.", "The page has no button for it yet."]);
  // The words of a real run (dream-team-run.ts).
  expect(openPoints("Found, left untouched: README says amounts are rounded once. total() rounds each line.")).toEqual(["README says amounts are rounded once. total() rounds each line."]);
  expect(openPoints("The fix is in. The page may deserve a job of its own.")).toEqual(["The page may deserve a job of its own."]);
});

test("what needs nobody: no open points, the limits a job kept, and what a task holds already", () => {
  for (const result of ["Done. All tests pass.", "Open points: none.", "lineTotal() is unchanged; src/page.ts was not touched.", "The owner's folders are untouched. I didn't touch the running host.",
    "Not tested: Safari.", "Later:\n| Page | Size |\n|---|---|", "Known limits: nobody needs to act as long as only one person signs in.", "Noticed: totals are rounded twice, now task 12.", "Left open: the second test has the same fault (#1234)"])
    expect([result, openPoints(result)]).toEqual([result, []]);
});

test("at most five points, and a long one is cut", () => {
  const points = openPoints("Follow-ups:\n" + Array.from({ length: 8 }, (_, i) => "- Point number " + i + " " + "x".repeat(300)).join("\n"));
  expect(points).toHaveLength(5);
  expect(points.every((p) => p.length <= 220 && p.endsWith("…"))).toBe(true);
});

test("similar titles share half their words", () => {
  expect(alike("Round the invoice totals once", "Invoice totals are rounded twice")).toBe(true);
  expect(alike("Round the invoice totals once", "Show invoices on the phone")).toBe(false);
});

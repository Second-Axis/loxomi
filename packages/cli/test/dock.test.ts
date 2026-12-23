// Regression tests for the bottom-docked input. Every case here is a bug
// that shipped and had to be found by looking at a screenshot — which is the
// expensive way to find them.
import { describe, expect, test } from "bun:test";
import { buildFrame, dockLayout, paintFrame, printAbove } from "../src/lineEditor";
import { width } from "../src/ui";

const base = { prompt: "aakash › ", cursor: 0, cols: 80, rows: 24 };

describe("input growth", () => {
  test("short input is one row", () => {
    const l = dockLayout({ ...base, buffer: "hello" });
    expect(l.inputLines).toHaveLength(1);
    expect(l.dockRows).toBe(5); // rule + 1 input + rule + footer + margin
  });

  test("typing past the terminal width WRAPS instead of truncating", () => {
    // The original bug: the input was clipped with truncateVisible, so
    // everything past the right edge vanished as you typed.
    const buffer = "x".repeat(200);
    const l = dockLayout({ ...base, buffer, cursor: buffer.length });
    expect(l.inputLines.length).toBeGreaterThan(1);
    // Nothing is lost: every character is still on screen somewhere.
    expect(l.inputLines.join("").replace(/\s/g, "")).toContain("x".repeat(150));
    // No row overflows the terminal.
    for (const line of l.inputLines) expect(width(line)).toBeLessThanOrEqual(base.cols);
  });

  test("the dock grows with the input, so the scroll region shrinks", () => {
    const one = dockLayout({ ...base, buffer: "hi" });
    const many = dockLayout({ ...base, buffer: "y".repeat(200), cursor: 200 });
    expect(many.dockRows).toBeGreaterThan(one.dockRows);
    expect(many.regionBottom).toBeLessThan(one.regionBottom);
    // The dock and the scroll region must exactly tile the screen.
    expect(one.regionBottom + one.dockRows).toBe(base.rows);
    expect(many.regionBottom + many.dockRows).toBe(base.rows);
  });

  test("a huge paste is capped and scrolls internally, keeping the caret visible", () => {
    const buffer = "z".repeat(5000);
    const l = dockLayout({ ...base, buffer, cursor: buffer.length, maxInputRows: 8 });
    expect(l.inputLines).toHaveLength(8);
    // The caret stays inside the shown window rather than running off it.
    expect(l.caretRow).toBeGreaterThanOrEqual(0);
    expect(l.caretRow).toBeLessThan(l.inputLines.length);
    // The dock can never eat the whole screen.
    expect(l.regionBottom).toBeGreaterThan(0);
  });
});

describe("caret placement", () => {
  test("sits after the prompt on an empty buffer", () => {
    const l = dockLayout({ ...base, buffer: "", cursor: 0 });
    expect(l.caretRow).toBe(0);
    expect(l.caretCol).toBe(width(base.prompt));
  });

  test("moves onto the second row once the text wraps", () => {
    const buffer = "w".repeat(100);
    const l = dockLayout({ ...base, buffer, cursor: buffer.length });
    expect(l.caretRow).toBe(1);
  });

  test("tracks a cursor moved back into the first row", () => {
    const buffer = "w".repeat(100);
    const l = dockLayout({ ...base, buffer, cursor: 5 });
    expect(l.caretRow).toBe(0);
    expect(l.caretCol).toBe(width(base.prompt) + 5);
  });
});

describe("layout invariants", () => {
  test("the input is boxed between two rules with a footer and margin", () => {
    const l = dockLayout({ ...base, buffer: "hi" });
    // ruleRow, input, rule, footer, margin — the last row is the screen's.
    expect(l.ruleRow + 1 + l.inputLines.length + 2).toBe(base.rows);
  });

  test("hints are clamped so they can never push the dock off screen", () => {
    const l = dockLayout({ ...base, buffer: "/", hints: 50 });
    // dockRows now includes the hint block, so the invariant is simply that
    // the dock and the scroll region still tile the screen with room to spare.
    expect(l.regionBottom).toBeGreaterThan(0);
    expect(l.regionBottom + l.dockRows).toBe(base.rows);
  });

  test("opening the menu pushes the input UP rather than covering it", () => {
    const closed = dockLayout({ ...base, buffer: "hi" });
    const open = dockLayout({ ...base, buffer: "/", hints: 6 });
    // More rows reserved, so the input's own row moves higher up the screen.
    expect(open.dockRows).toBeGreaterThan(closed.dockRows);
    expect(open.ruleRow).toBeLessThan(closed.ruleRow);
  });

  test("a very short terminal still yields a usable region", () => {
    const l = dockLayout({ ...base, buffer: "hi", rows: 8 });
    expect(l.regionBottom).toBeGreaterThan(0);
    expect(l.regionBottom + l.dockRows).toBe(8);
  });
});

describe("printAbove", () => {
  test("undocked, output passes straight through", () => {
    const seen: string[] = [];
    const real = console.log;
    console.log = (...a: unknown[]) => seen.push(a.join(" "));
    try {
      printAbove(() => console.log("agent said something"));
    } finally {
      console.log = real;
    }
    expect(seen).toEqual(["agent said something"]);
  });

  test("a throwing writer is not swallowed", () => {
    expect(() => printAbove(() => { throw new Error("boom"); })).toThrow("boom");
  });
});

// Multi-line composing, following opencode: enter submits, ctrl+J inserts a
// newline, and the input grows to hold it.
describe("multi-line input", () => {
  test("newlines in the buffer become separate rows", () => {
    const l = dockLayout({ ...base, buffer: "first\nsecond\nthird", cursor: 0 });
    expect(l.inputLines).toHaveLength(3);
    expect(l.inputLines[0]).toContain("first");
    expect(l.inputLines[1]).toBe("second");
    expect(l.inputLines[2]).toBe("third");
  });

  test("the caret tracks onto later logical lines", () => {
    const buffer = "abc\ndefgh";
    // Cursor just after "def" — second logical line, 3 chars in.
    const l = dockLayout({ ...base, buffer, cursor: buffer.indexOf("defgh") + 3 });
    expect(l.caretRow).toBe(1);
    expect(l.caretCol).toBe(3);
  });

  test("each logical line still hard-wraps at the terminal width", () => {
    const l = dockLayout({ ...base, buffer: `short\n${"q".repeat(200)}`, cursor: 0 });
    // 1 row for "short", plus ceil(200/80) = 3 for the long line.
    expect(l.inputLines.length).toBe(4);
    for (const line of l.inputLines) expect(width(line)).toBeLessThanOrEqual(base.cols);
  });

  test("max height scales with the terminal instead of a fixed constant", () => {
    const buffer = Array.from({ length: 60 }, (_, i) => `line ${i}`).join("\n");
    const tall = dockLayout({ ...base, buffer, cursor: 0, rows: 60 });
    const short = dockLayout({ ...base, buffer, cursor: 0, rows: 24 });
    expect(tall.inputLines.length).toBeGreaterThan(short.inputLines.length);
    expect(short.inputLines.length).toBe(8); // max(6, floor(24/3)) = 8
    expect(tall.inputLines.length).toBe(20); // max(6, floor(60/3)) = 20
  });
});

// The frame model is the architectural fix: the dock is built as data and
// diffed, so the imperative mistakes that caused every dock bug so far —
// writing a row without clearing it, positioning the caret before setting the
// scroll region — are not expressible.
describe("frame diffing", () => {
  const frameFor = (buffer: string, rows = 24) => {
    const layout = dockLayout({ ...base, buffer, cursor: buffer.length, rows });
    return buildFrame({
      layout,
      hintLines: [],
      rule: "─".repeat(base.cols),
      footer: "footer",
      promptWidth: width(base.prompt),
    });
  };

  test("the first paint sets the scroll region before positioning the caret", () => {
    const out = paintFrame(frameFor("hi"), null);
    const region = out.indexOf("[1;");
    const caret = out.lastIndexOf("H");
    expect(region).toBeGreaterThanOrEqual(0);
    // DECSTBM homes the cursor, so it must come first or the caret jumps to
    // row 1 — the bug that put the cursor at the top of the screen.
    expect(region).toBeLessThan(caret);
  });

  test("an unchanged frame repaints nothing but the caret", () => {
    const f = frameFor("hi");
    const out = paintFrame(f, f);
    expect(out).not.toContain("[2K"); // no row was rewritten
    expect(out).toMatch(/\x1b\[\d+;\d+H$/); // just the caret
  });

  test("rows the dock no longer occupies are cleared", () => {
    // Shrinking the input reclaims rows; leaving them painted is exactly the
    // "memory recalled────────" bug.
    const tall = frameFor("y".repeat(300));
    const short = frameFor("hi");
    const out = paintFrame(short, tall);
    for (const row of tall.rows.keys()) {
      if (!short.rows.has(row)) expect(out).toContain(`\x1b[${row};1H\x1b[2K`);
    }
  });

  test("a first paint wipes the dock area before drawing it", () => {
    // With no previous frame there is nothing to diff against, so the whole
    // block below the dock's top row is cleared — otherwise stale rows
    // survive (menu entries left behind after the "/" was deleted).
    const f = frameFor("hello");
    const out = paintFrame(f, null);
    const top = Math.min(...f.rows.keys());
    expect(out).toContain(`\x1b[${top};1H\x1b[0J`);
  });

  test("an incremental paint clears each row it rewrites", () => {
    const before = frameFor("hi");
    const after = frameFor("different text");
    const out = paintFrame(after, before);
    const writes = out.match(/\x1b\[\d+;1H(\x1b\[2K)?/g) ?? [];
    expect(writes.length).toBeGreaterThan(0);
    for (const w of writes) expect(w).toContain("[2K");
  });

  test("resizing the dock re-emits the scroll region", () => {
    const one = frameFor("hi");
    const many = frameFor("y".repeat(300));
    expect(paintFrame(many, one)).toContain(`\x1b[1;${many.regionBottom}r`);
  });
});

// Submitting a multi-row input left the old input painted on screen, so the
// same text appeared twice: once echoed above the dock, once as debris in the
// rows the dock had just vacated.
//
// The mechanism is the interaction of two correct-looking pieces. Echoing the
// line scrolls the region, which invalidates the frame memory; with no
// previous frame the clear falls back to `[0J` from the dock's top row. But
// the dock just SHRANK, so its new top is *below* the old one, and `[0J` only
// erases downward. The vacated rows are unreachable.
describe("a shrinking dock leaves nothing behind", () => {
  const frameFor = (buffer: string) => {
    const layout = dockLayout({ ...base, buffer, cursor: buffer.length });
    return buildFrame({
      layout,
      hintLines: [],
      rule: "─".repeat(base.cols),
      footer: "footer",
      promptWidth: width(base.prompt),
    });
  };

  const rowsClearedBy = (out: string) =>
    new Set([...out.matchAll(/\x1b\[(\d+);1H\x1b\[2K/g)].map(m => Number(m[1])));

  test("rows vacated by a shrink are cleared even with no previous frame", () => {
    // A five-row paste, submitted: the buffer empties and the dock collapses.
    const tall = frameFor("x".repeat(400));
    const short = frameFor("");
    const tallTop = Math.min(...tall.rows.keys());
    const shortTop = Math.min(...short.rows.keys());
    expect(tallTop).toBeLessThan(shortTop); // the dock really did shrink

    const out = paintFrame(short, null, tallTop);
    const cleared = rowsClearedBy(out);
    for (let row = tallTop; row < shortTop; row++) {
      expect(cleared.has(row), `row ${row} left painted`).toBe(true);
    }
  });

  test("without the high-water mark the debris is provably unreachable", () => {
    // Pins the actual defect: `[0J` from the new top cannot erase upward.
    const tall = frameFor("x".repeat(400));
    const short = frameFor("");
    const out = paintFrame(short, null);
    const tallTop = Math.min(...tall.rows.keys());
    const shortTop = Math.min(...short.rows.keys());
    expect(out).toContain(`\x1b[${shortTop};1H\x1b[0J`);
    expect(rowsClearedBy(out).has(tallTop)).toBe(false);
  });

  test("a growing dock does not clear rows it is about to draw", () => {
    const short = frameFor("hi");
    const tall = frameFor("y".repeat(400));
    const out = paintFrame(tall, null, Math.min(...short.rows.keys()));
    // Every row the new frame draws must still be written, not just wiped.
    for (const [row, text] of tall.rows) {
      if (text) expect(out).toContain(`\x1b[${row};1H\x1b[2K${text}`);
    }
  });

  test("an unchanged dock size clears nothing extra", () => {
    const f = frameFor("hi");
    const top = Math.min(...f.rows.keys());
    const out = paintFrame(f, null, top);
    // Only the dock's own rows are touched; nothing above it.
    for (const row of rowsClearedBy(out)) expect(row).toBeGreaterThanOrEqual(top);
  });
});

// A growing dock must never eat the transcript. The status row made the dock
// grow at turn START — and the row it claimed was the region's bottom row,
// which at exactly that moment held the user's just-echoed message. The
// message was painted over, then destroyed for good when the dock shrank
// back. Fundamentals: the transcript is append-only; the dock may only take
// rows the transcript has vacated.
describe("a growing dock vacates rows instead of eating them", () => {
  const frameFor = (buffer: string, status = false) => {
    const layout = dockLayout({ ...base, buffer, cursor: buffer.length, statusRows: status ? 1 : 0 });
    return buildFrame({
      layout,
      hintLines: [],
      rule: "─".repeat(base.cols),
      footer: "footer",
      promptWidth: width(base.prompt),
      ...(status ? { status: "  ⠹ working 1s" } : {}),
    });
  };

  test("region shrink scrolls the transcript up FIRST, then moves the fence", () => {
    const idle = frameFor("");
    const busy = frameFor("", true);
    expect(busy.regionBottom).toBe(idle.regionBottom - 1); // dock grew by one
    const out = paintFrame(busy, idle);
    const scroll = out.indexOf("\x1b[1S");
    const region = out.indexOf(`\x1b[1;${busy.regionBottom}r`);
    expect(scroll).toBeGreaterThanOrEqual(0);
    expect(region).toBeGreaterThanOrEqual(0);
    // Scroll while the OLD region is still in effect — after the fence moves,
    // the bottom row is already the dock's and the content in it is lost.
    expect(scroll).toBeLessThan(region);
  });

  test("the same holds when the frame memory was just invalidated", () => {
    // The real sequence: echo scrolls the region → invalidateFrame → the
    // busy repaint arrives with prev === null. The physical region is only
    // known through the remembered bottom, which must trigger the same
    // scroll.
    const idle = frameFor("");
    const busy = frameFor("", true);
    const out = paintFrame(busy, null, Math.min(...idle.rows.keys()), idle.regionBottom);
    expect(out.indexOf("\x1b[1S")).toBeGreaterThanOrEqual(0);
    expect(out.indexOf("\x1b[1S")).toBeLessThan(out.indexOf(`\x1b[1;${busy.regionBottom}r`));
  });

  test("a shrinking dock scrolls nothing — the region grows into blank rows", () => {
    const busy = frameFor("", true);
    const idle = frameFor("");
    expect(paintFrame(idle, busy)).not.toContain("S");
  });

  test("an unchanged region scrolls nothing", () => {
    const f = frameFor("hi");
    expect(paintFrame(f, f)).not.toContain("[1S");
  });
});

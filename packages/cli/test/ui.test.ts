// Terminal rendering: the wrapping rules that make agent output readable.
import { describe, expect, test } from "bun:test";
import { chunkVisible, renderMarkdown, termWidth, width, wrapVisible } from "../src/ui";

describe("wrapVisible", () => {
  test("breaks on spaces, never mid-word", () => {
    const lines = wrapVisible("alpha bravo charlie delta echo foxtrot", 20);
    for (const l of lines) expect(width(l)).toBeLessThanOrEqual(20);
    expect(lines.join(" ")).toBe("alpha bravo charlie delta echo foxtrot");
    // Every line is whole words.
    for (const l of lines) expect(l.trim()).toBe(l);
  });

  test("counts ANSI escapes as zero-width", () => {
    const coloured = "\x1b[32mgreen\x1b[0m words that should still fit on one line";
    const plain = "green words that should still fit on one line";
    expect(wrapVisible(coloured, 50)).toHaveLength(wrapVisible(plain, 50).length);
  });

  test("a word longer than the measure gets its own line rather than being lost", () => {
    const long = "supercalifragilisticexpialidocious";
    const lines = wrapVisible(`hi ${long} bye`, 10);
    expect(lines.join(" ")).toContain(long);
  });
});

describe("renderMarkdown layout", () => {
  const render = (md: string) => renderMarkdown(md).split("\n");

  test("wraps paragraphs to the terminal measure", () => {
    const lines = render("word ".repeat(120).trim());
    for (const l of lines) expect(width(l)).toBeLessThanOrEqual(termWidth());
    expect(lines.length).toBeGreaterThan(1);
  });

  test("bullet continuations align under the text, not at column 0", () => {
    const lines = render(`- ${"detail ".repeat(60).trim()}`);
    expect(lines.length).toBeGreaterThan(1);
    expect(lines[0]).toMatch(/^ {2}\S/); // marker at the indent
    // Every continuation is indented past the marker — no ragged left edge.
    for (const l of lines.slice(1)) expect(l).toMatch(/^ {4}\S/);
  });

  test("numbered continuations align under the text", () => {
    const lines = render(`1. ${"detail ".repeat(60).trim()}`);
    for (const l of lines.slice(1)) expect(l).toMatch(/^ {5}\S/);
  });

  test("a zero-width terminal falls back to 80, not the 40 floor", () => {
    const real = process.stdout.columns;
    try {
      Object.defineProperty(process.stdout, "columns", { value: 0, configurable: true });
      expect(termWidth()).toBe(80);
    } finally {
      Object.defineProperty(process.stdout, "columns", { value: real, configurable: true });
    }
  });
});

// chunkVisible backs the input line; wrapVisible backs prose. The difference
// matters: an unbroken 200-char paste has no spaces to word-wrap on, and the
// caret is located by `offset / cols`, so input rows must break exactly there.
describe("chunkVisible", () => {
  test("breaks mid-word at exactly the measure", () => {
    const chunks = chunkVisible("x".repeat(250), 80);
    expect(chunks).toHaveLength(4);
    for (const c of chunks.slice(0, -1)) expect(width(c)).toBe(80);
    expect(chunks.join("")).toBe("x".repeat(250));
  });

  test("keeps ANSI sequences intact and counts them as zero-width", () => {
    const coloured = `\x1b[32m${"a".repeat(100)}\x1b[0m`;
    const chunks = chunkVisible(coloured, 40);
    expect(chunks).toHaveLength(3);
    expect(width(chunks[0]!)).toBe(40);
    // No escape sequence was cut in half.
    for (const c of chunks) expect(c).not.toMatch(/\x1b\[[0-9;]*$/);
  });

  test("text shorter than the measure is one chunk", () => {
    expect(chunkVisible("hello", 80)).toEqual(["hello"]);
    expect(chunkVisible("", 80)).toEqual([""]);
  });
});

describe("Markdown tables", () => {
  function at(cols: number, text: string) {
    const before = Object.getOwnPropertyDescriptor(process.stdout, "columns");
    try {
      Object.defineProperty(process.stdout, "columns", { value: cols, configurable: true });
      return renderMarkdown(text)
        .replace(/\x1b\[[0-9;]*m/g, "")
        .split("\n");
    } finally {
      if (before) Object.defineProperty(process.stdout, "columns", before);
      else Reflect.deleteProperty(process.stdout, "columns");
    }
  }
  const totals = [
    "|  | All time |",
    "|---|---|",
    "| Sessions | 37 |",
    "| Input tokens | 10,265,664 (9,353,984 of them served from the prompt cache) |",
    "| Output tokens | 117,408 |",
  ].join("\n");
  const quotas = [
    "| Account | Used | Resets (UTC) |",
    "|---|---:|---|",
    "| account-a | 0 | Fri Dec 18, 01:00 |",
    "| account-b | 15 | Sat Dec 19, 17:43 |",
  ].join("\n");
  test("blank leading headers, long cells and reset timestamps stay aligned", () => {
    for (const sample of [totals, quotas]) {
      for (const cols of [36, 40, 50, 64, 80, 110, 200]) {
        const lines = at(cols, sample);
        const len = width(lines[0]!);
        expect(len).toBeLessThan(cols);
        expect(lines.every((line) => width(line) === len)).toBeTrue();
        expect(lines.join("")).not.toContain("|---");
        expect(lines.join("")).toContain("╭");
        expect(lines.join("")).toContain("╯");
        const boundaries = lines.filter((l) => l.includes("│")).map((l) => l.split("│").map(width));
        for (const b of boundaries) expect(b).toEqual(boundaries[0]!);
        const data = lines.join("").replace(/[─│├┤┬┼╰╭╮╯┴\s]/g, "");
        expect(data).toBe(
          sample
            .split("\n")
            .filter((_, i) => i !== 1)
            .join("")
            .replace(/[|\s]/g, ""),
        );
      }
    }
  });
  test("alignment markers, omitted outer pipes, inline code, and escaped pipes", () => {
    const lines = at(70, "Name | Expression | Runs\n:--- | :---: | ---:\nitem | `a|b` | 3\nother | a\\|b | 172");
    expect(lines.join("\n")).toContain("a|b");
    expect(lines.find((l) => l.includes("item"))).toMatch(/ +3 │$/);
    expect(lines.find((l) => l.includes("other"))).toMatch(/ +172 │$/);
    const row = lines.find((l) => l.includes("other"))!;
    expect(row).toMatch(/│ +a\|b +│/);
  });
  test("narrow terminals retain all fields, including Unicode and long unbroken strings", () => {
    const text =
      "| Service | State | Description | Team |\n|---|---|---|---|\n| 東京 | Ready | abcdefghijklmnopqrstuvwxyz | Team42 |";
    const lines = at(24, text);
    expect(lines.every((l) => width(l) < 24)).toBeTrue();
    for (const field of ["東京", "Ready", "abcdefghijklmnopqrstuvwxyz", "Team42"])
      expect(lines.join("").replace(/\s/g, "")).toContain(field);
    const wide = at(80, text);
    expect(wide.every((l) => width(l) === width(wide[0]!))).toBeTrue();
  });
  test("multiple tables coexist with surrounding text, literal pipes and code fences", () => {
    const lines = at(
      80,
      [
        "intro",
        totals,
        "",
        "interlude",
        quotas,
        "",
        "end",
        "a | b",
        "c | d",
        "```md",
        totals,
        "```",
        "~~~",
        quotas,
        "~~~",
      ].join("\n"),
    );
    expect(lines.filter((l) => l.startsWith("  ╭─") && l.includes("┬"))).toHaveLength(2);
    expect(lines.filter((l) => l.includes("|---"))).toHaveLength(2);
    for (const text of ["intro", "interlude", "end", "a | b", "c | d"]) expect(lines.join("\n")).toContain(text);
  });
});

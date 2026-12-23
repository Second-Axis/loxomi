export type Alignment = "left" | "right" | "center";
export type Table = { header: string[]; rows: string[][]; alignment: Alignment[]; next: number };

// A pipe inside an inline code span or escaped with a backslash is a cell
// value. Strip only real outer borders, preserving empty header cells.
function splitRow(raw: string): string[] | undefined {
  const line = raw.trim();
  if (!line.includes("|")) return;
  const cells: string[] = [];
  let cell = "";
  let border = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    border = false;
    if (ch === "\\" && i + 1 < line.length) {
      const next = line[++i]!;
      cell += next === "|" ? "|" : ch + next;
    } else if (ch === "`") {
      let end = i + 1;
      while (line[end] === "`") end++;
      const ticks = line.slice(i, end);
      const close = line.indexOf(ticks, end);
      if (close !== -1) end = close + ticks.length;
      cell += line.slice(i, end).replaceAll("\\|", "|");
      i = end - 1;
    } else if (ch === "|") {
      border = true;
      if (i !== 0) cells.push(cell.trim());
      cell = "";
    } else cell += ch;
  }
  if (!border) cells.push(cell.trim());
  if (cells.length < 2 && !(line.startsWith("|") && border && cells.length === 1)) return;
  return cells;
}

export function parseTable(lines: string[], start: number): Table | undefined {
  const rule = lines[start + 1];
  if (!rule || !rule.includes("|") || !/^[\s|:-]+$/.test(rule)) return;
  const markers = splitRow(rule);
  if (!markers?.every((s) => /^:?-+:?$/.test(s))) return;
  const header = splitRow(lines[start]!);
  if (!header || header.length !== markers.length) return;
  const alignment = markers.map<Alignment>((s) =>
    s.endsWith(":") ? (s.startsWith(":") ? "center" : "right") : "left",
  );
  const rows: string[][] = [];
  let next = start + 2;
  for (; next < lines.length; next++) {
    const raw = lines[next]!;
    if (/^\s*(?:```|~~~|#\s|[-*+]\s)/.test(raw)) break;
    const cells = splitRow(raw);
    // Do not silently drop text from an unrelated line or malformed row.
    if (!cells || cells.length > header.length) break;
    while (cells.length < header.length) cells.push("");
    rows.push(cells);
  }
  return { header, rows, alignment, next };
}

// Small columns keep their natural width. Divide remaining cells among
// longer columns and switch to labelled records when a grid gets too tight.
export function columnWidths(preferred: number[], budget: number): number[] | undefined {
  const order = preferred.map((n, i) => ({ n, i })).sort((a, b) => a.n - b.n);
  const result: number[] = [];
  for (const [j, { n, i }] of order.entries()) {
    const available = Math.floor(budget / (order.length - j));
    if (available < Math.min(n, 8)) return;
    result[i] = Math.min(available, n);
    budget -= result[i]!;
  }
  return result;
}

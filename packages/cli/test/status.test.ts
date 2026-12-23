// The working indicator. Two bugs live here, both found on a screenshot
// rather than by a test, which is the expensive way to find them:
//   1. the spinner was dropped for a once-a-second number, which reads as a
//      stalled process because a counter that changes every 1000ms looks
//      exactly like a frozen one;
//   2. an attached guest got `ui.Spinner`, which writes at the cursor — and
//      the cursor now lives inside the bottom-docked input, so the spinner
//      painted over the field they type into.
import { describe, expect, test } from "bun:test";
import { TICK_MS, busyAfter, spinnerFrame, statusLine } from "../src/status";
import { buildFrame, dockLayout } from "../src/lineEditor";
import { width } from "../src/ui";

describe("spinner animation", () => {
  test("the glyph actually changes between ticks", () => {
    // The regression: a status that only re-renders a whole-second counter is
    // indistinguishable from a hung process.
    expect(spinnerFrame(0)).not.toBe(spinnerFrame(TICK_MS));
  });

  test("it repaints fast enough to read as motion", () => {
    expect(TICK_MS).toBeLessThanOrEqual(125);
  });

  test("a full second shows many distinct frames, not one", () => {
    const seen = new Set<string>();
    for (let ms = 0; ms < 1000; ms += TICK_MS) seen.add(spinnerFrame(ms));
    expect(seen.size).toBeGreaterThan(4);
  });

  test("frames cycle rather than running off the end", () => {
    expect(spinnerFrame(10_000_000)).toBeTruthy();
    expect(spinnerFrame(0)).toBe(spinnerFrame(10 * 1000 / 8)); // one full rotation
  });

  test("a negative or zero clock never crashes or yields undefined", () => {
    expect(spinnerFrame(-500)).toBeTruthy();
    expect(statusLine({ busy: true, elapsedMs: -500 })).toContain("0s");
  });
});

describe("status text", () => {
  test("idle renders nothing at all", () => {
    expect(statusLine({ busy: false, elapsedMs: 9999 })).toBe("");
  });

  test("busy carries a glyph, a label and elapsed seconds", () => {
    const line = statusLine({ busy: true, elapsedMs: 3000, hint: "esc to stop" });
    expect(line).toContain("working");
    expect(line).toContain("3s");
    expect(line).toContain("esc to stop");
    expect(line.startsWith(spinnerFrame(3000))).toBe(true);
  });

  test("the label is overridable so a guest sees whose work it is", () => {
    expect(statusLine({ busy: true, elapsedMs: 0, label: "agent working" })).toContain(
      "agent working",
    );
  });

  test("no hint means no trailing separator", () => {
    expect(statusLine({ busy: true, elapsedMs: 0 })).not.toContain("·");
  });
});

// An attached client has no direct knowledge of turns — the event stream is
// the only signal it gets. This reducer is what makes a guest's footer agree
// with the host's.
describe("busy inferred from the event stream", () => {
  test("someone's message starts the clock", () => {
    expect(busyAfter("message.user", false)).toBe(true);
  });

  test("a completed turn stops it", () => {
    expect(busyAfter("turn.completed", true)).toBe(false);
  });

  test("a failed turn stops it too — the stop reason rides in the same event", () => {
    // Turn failures used to be swallowed; if they also left the spinner up,
    // the session would look busy forever.
    expect(busyAfter("turn.completed", true)).toBe(false);
  });

  test("waiting on a human is NOT the agent working", () => {
    // Otherwise the person being asked sees "working" while the harness is in
    // fact waiting on them — the exact shape of an apparent hang.
    expect(busyAfter("question.asked", true)).toBe(false);
  });

  test("answering resumes it", () => {
    expect(busyAfter("question.answered", false)).toBe(true);
  });

  test("unrelated events leave the state untouched", () => {
    for (const kind of ["message.agent", "tool.started", "memory.injected", "member.joined"]) {
      expect(busyAfter(kind, true)).toBe(true);
      expect(busyAfter(kind, false)).toBe(false);
    }
  });

  test("a whole session replays to idle", () => {
    const stream = [
      "member.joined",
      "message.user",
      "tool.started",
      "message.agent",
      "question.asked",
      "question.answered",
      "message.agent",
      "turn.completed",
    ];
    expect(stream.reduce((busy, k) => busyAfter(k, busy), false)).toBe(false);
  });

  test("mid-turn, the guest's footer is busy", () => {
    const upToTool = ["message.user", "tool.started"].reduce(
      (busy, k) => busyAfter(k, busy),
      false,
    );
    expect(upToTool).toBe(true);
    expect(statusLine({ busy: upToTool, elapsedMs: 2000, label: "agent working" })).toContain(
      "agent working",
    );
  });
});

// The status row. Two placements failed before this one:
//   1. `ui.Spinner` wrote at the cursor, which lives inside the docked input;
//   2. the footer appended it after the workspace/model info and truncated
//      the JOINED string, so any terminal under ~90 columns silently cut the
//      spinner off the end — indistinguishable from a hung harness.
// It now has its own dock row above the top rule, directly under the agent's
// output — where Claude Code puts it — competing with nothing.
describe("status row placement", () => {
  const layoutFor = (status: boolean, buffer = "hi") =>
    dockLayout({ prompt: "aakash › ", buffer, cursor: buffer.length, cols: 80, rows: 24, statusRows: status ? 1 : 0 });

  const frameFor = (status?: string) => {
    const layout = layoutFor(!!status);
    return buildFrame({
      layout,
      hintLines: [],
      rule: "─".repeat(80),
      footer: "  info | model | ctx",
      promptWidth: width("aakash › "),
      ...(status ? { status } : {}),
    });
  };

  test("busy: the status row sits directly ABOVE the top rule", () => {
    const layout = layoutFor(true);
    const f = frameFor("  ⠹ working 3s · esc to stop");
    expect(f.rows.get(layout.ruleRow - 1)).toContain("working 3s");
    // The transcript region ends right above it — under the agent's output.
    expect(layout.ruleRow - 1).toBe(layout.regionBottom + 1);
  });

  test("busy: the dock grows a row; idle: it gives the row back", () => {
    expect(layoutFor(true).dockRows).toBe(layoutFor(false).dockRows + 1);
    expect(layoutFor(true).regionBottom).toBe(layoutFor(false).regionBottom - 1);
  });

  test("the footer never carries the status", () => {
    const layout = layoutFor(true);
    const f = frameFor("  ⠹ working 3s · esc to stop");
    // The footer row is dock bottom minus the margin row.
    const footerRow = Math.max(...f.rows.keys()) - 1;
    expect(f.rows.get(footerRow)).toContain("info | model");
    expect(f.rows.get(footerRow)).not.toContain("working");
    expect(footerRow).toBeGreaterThan(layout.ruleRow);
  });

  test("dock and region still tile the screen exactly, busy or idle", () => {
    for (const busy of [true, false]) {
      const l = layoutFor(busy);
      expect(l.regionBottom + l.dockRows).toBe(24);
    }
  });

  test("a narrow terminal gets the whole row for the status", () => {
    // Its own row means nothing competes with it — the old failure mode
    // (info written first, status truncated off the end) cannot recur.
    const layout = layoutFor(true);
    const f = buildFrame({
      layout,
      hintLines: [],
      rule: "─".repeat(60),
      footer: "  info",
      promptWidth: 9,
      status: "  ⠹ working 12s · esc to stop",
    });
    expect(f.rows.get(layout.ruleRow - 1)).toContain("working 12s · esc to stop");
  });

  test("the menu still fits alongside the status row", () => {
    const l = dockLayout({ prompt: "› ", buffer: "/", cursor: 1, cols: 80, rows: 24, hints: 6, statusRows: 1 });
    expect(l.hintCount).toBeGreaterThan(0);
    expect(l.regionBottom).toBeGreaterThan(0);
    expect(l.regionBottom + l.dockRows).toBe(24);
  });
});

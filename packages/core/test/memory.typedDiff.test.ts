// TESTING.md layer 3: the typed-diff fixtures — known failure modes as
// named regression tests, on synthetic statements.
import { describe, expect, test } from "bun:test";
import { extractTypedValues, isTypedUpdate } from "../src/memory/typedDiff";
import fixtures from "../../../fixtures/typed-diff.fixtures.json";

describe("typed-value diff", () => {
  for (const [i, pair] of fixtures.updates.entries()) {
    test(`update #${i}: "${pair.prev.slice(0, 40)}..." → typed update`, () => {
      expect(isTypedUpdate(pair.prev, pair.next)).toBe(true);
    });
  }

  for (const [i, pair] of fixtures.distinct.entries()) {
    test(`distinct #${i}: unrelated statements are NOT typed updates`, () => {
      expect(isTypedUpdate(pair.prev, pair.next)).toBe(false);
    });
  }

  for (const [i, pair] of fixtures.no_typed_values.entries()) {
    test(`no-typed-values #${i}: prose-only changes never trip the typed path`, () => {
      expect(isTypedUpdate(pair.prev, pair.next)).toBe(false);
    });
  }

  // The known-open gap, documented as an expected failure. When we close it
  // (entity-level diffing), flip this to expect(true) and move it to updates.
  for (const [i, pair] of fixtures.known_gap_person_substitution.entries()) {
    test(`KNOWN GAP #${i}: person substitution is not yet caught (tracked)`, () => {
      expect(isTypedUpdate(pair.prev, pair.next)).toBe(false);
    });
  }

  test("extraction claims dates/money/percent/version before bare numbers", () => {
    const v = extractTypedValues("Renewal on 2031-01-15 for $12,345 (3.2% uplift, v2.1.0), 500 seats");
    expect(v.isoDate).toEqual(["2031-01-15"]);
    expect(v.money?.[0]).toContain("12345");
    expect(v.percent?.length).toBe(1);
    expect(v.version).toEqual(["v2.1.0"]);
    expect(v.number).toEqual(["500"]);
  });
});

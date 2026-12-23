// appendProjectContract: contract_bind's persistence into the project book.
// Creates the file when absent, appends when present, refuses duplicates and
// corrupt books, and never disturbs sibling keys.
import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Contract } from "@secondaxis/core";
import { appendProjectContract, contractsFor, removeProjectContract } from "../src/config";

const contract = (id: string): Contract => ({ id, mode: "sign", terms: "the rule", tools: "bash", owner: "aakash" });

describe("appendProjectContract", () => {
  test("creates .secondaxis/contracts.json on first bind; contractsFor sees it", async () => {
    const ws = await mkdtemp(join(tmpdir(), "sax-bindp-"));
    appendProjectContract(ws, contract("first-rule"));
    const parsed = JSON.parse(await readFile(join(ws, ".secondaxis", "contracts.json"), "utf8")) as { contracts: Contract[] };
    expect(parsed.contracts.map((c) => c.id)).toEqual(["first-rule"]);
    expect(contractsFor(ws).map((c) => c.id)).toContain("first-rule");
  });

  test("appends without disturbing existing contracts or sibling keys", async () => {
    const ws = await mkdtemp(join(tmpdir(), "sax-bindp-"));
    await mkdir(join(ws, ".secondaxis"), { recursive: true });
    await writeFile(
      join(ws, ".secondaxis", "contracts.json"),
      JSON.stringify({ note: "hand-written", contracts: [contract("existing")] }),
    );
    appendProjectContract(ws, contract("added"));
    const parsed = JSON.parse(await readFile(join(ws, ".secondaxis", "contracts.json"), "utf8")) as {
      note: string;
      contracts: Contract[];
    };
    expect(parsed.note).toBe("hand-written");
    expect(parsed.contracts.map((c) => c.id)).toEqual(["existing", "added"]);
  });

  test("removeProjectContract removes exactly the named contract; absent ids and missing books throw", async () => {
    const ws = await mkdtemp(join(tmpdir(), "sax-bindp-"));
    appendProjectContract(ws, contract("keep"));
    appendProjectContract(ws, contract("drop"));
    const removed = removeProjectContract(ws, "drop");
    expect(removed.id).toBe("drop");
    expect(contractsFor(ws).map((c) => c.id)).toEqual(["keep"]);
    expect(() => removeProjectContract(ws, "ghost")).toThrow(/not in the project book/);

    const empty = await mkdtemp(join(tmpdir(), "sax-bindp-"));
    expect(() => removeProjectContract(empty, "x")).toThrow(/no project contract book/);
  });

  test("refuses a duplicate id and a corrupt book", async () => {
    const ws = await mkdtemp(join(tmpdir(), "sax-bindp-"));
    appendProjectContract(ws, contract("dup"));
    expect(() => appendProjectContract(ws, contract("dup"))).toThrow(/already exists/);

    const ws2 = await mkdtemp(join(tmpdir(), "sax-bindp-"));
    await mkdir(join(ws2, ".secondaxis"), { recursive: true });
    await writeFile(join(ws2, ".secondaxis", "contracts.json"), "{not json");
    expect(() => appendProjectContract(ws2, contract("x"))).toThrow(/not valid JSON/);
  });
});

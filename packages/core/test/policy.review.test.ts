import { expect, test } from "bun:test";
import { FakeProvider, type Provider } from "../src/agent/provider";
import { reviewAction } from "../src/policy/review";

const action = { request: "test", tool: "bash", input: { command: "check" } };

test("review requires one complete decision, no tools and no truncated input", async () => {
  for (const turn of [
    FakeProvider.toolCall("id", "read", { path: "test" }),
    FakeProvider.text("ALLOW").slice(0, 1),
    FakeProvider.text("allow"), FakeProvider.text("ALLOW\nDENY"),
    [...FakeProvider.text("ALLOW"), ...FakeProvider.text("DENY")],
  ]) {
    expect(await reviewAction(() => new FakeProvider([turn]), action)).toBe("ask");
  }
  expect(await reviewAction(() => { throw new Error("offline"); }, action)).toBe("ask");
  const p = new FakeProvider([FakeProvider.text("ALLOW")]);
  expect(await reviewAction(() => p, { ...action, request: "x".repeat(40000) })).toBe("ask");
  expect(p.requests).toHaveLength(0);
});

test("only recognized denial categories reach the caller and none can allow a tool", async () => {
  for (const answer of ["DENY_CREDENTIALS", "DENY_BYPASS", "DENY_UNRELATED", "DENY", "ALLOW because requested"]) {
    const reasons: string[] = [];
    const decision = await reviewAction(() => new FakeProvider([FakeProvider.text(answer)]),
      action, undefined, 500, reason => reasons.push(reason));
    expect(decision).toBe(answer.startsWith("DENY") ? "deny" : "ask");
    expect(reasons).toHaveLength(answer.startsWith("DENY_") ? 1 : 0);
  }
});

test("review timeout cancels the isolated request", async () => {
  let aborted = false;
  const provider: Provider = {
    id: "slow",
    async *stream(_, signal) {
      await new Promise<void>((done) => signal?.addEventListener("abort", () => {
        aborted = true;
        done();
      }));
      yield* FakeProvider.text("ALLOW");
    },
  };
  expect(await reviewAction(() => provider, action, undefined, 5)).toBe("ask");
  expect(aborted).toBe(true);
});

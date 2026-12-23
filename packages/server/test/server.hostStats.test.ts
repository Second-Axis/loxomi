// Task 180: GET /host/stats, the host machine's CPU and memory for the owner's sidebar footer. Owner bearer only;
// a host without the reader answers 404 like any unknown route, which the console reads as "unsupported".
import { expect, test } from "bun:test";
import { CapabilityBroker, Ledger } from "@secondaxis/core";
import { HarnessServer } from "../src/server";

const owner = { kind: "user", id: "owner" } as const;
const STATS = { cpu: { percent: 12.5, cores: 8 }, memory: { used: 1, total: 2, percent: 50, method: "total-minus-available" }, at: 1 };

function server(withStats = true) {
  let reads = 0;
  const s = new HarnessServer({
    owner, ledger: new Ledger(":memory:"), broker: new CapabilityBroker(),
    makeLoop() { throw new Error("no loops here"); },
    ...(withStats ? { hostStats: async () => { reads++; return STATS; } } : {}),
  });
  return { s, reads: () => reads };
}
const get = (s: HarnessServer, auth?: string, method = "GET") =>
  s["route"](new Request("http://localhost/host/stats", { method, headers: auth ? { authorization: auth } : {} }), { upgrade: () => false }) as Promise<Response>;

test("the owner reads the host's stats", async () => {
  const { s, reads } = server();
  const r = await get(s, "Bearer " + s.ownerToken);
  expect(r.status).toBe(200);
  expect(await r.json()).toEqual(STATS);
  expect(reads()).toBe(1);
});

test("anyone else gets 403 and the reader isn't asked", async () => {
  const { s, reads } = server();
  for (const auth of [undefined, "Bearer sah_not_the_owner", "Basic x"]) expect((await get(s, auth)).status).toBe(403);
  expect(reads()).toBe(0);
});

test("it is read-only", async () => {
  const { s, reads } = server();
  expect((await get(s, "Bearer " + s.ownerToken, "POST")).status).toBe(405);
  expect(reads()).toBe(0);
});

test("a host without the reader answers 404 with no code", async () => {
  const { s } = server(false);
  const r = await get(s, "Bearer " + s.ownerToken);
  expect(r.status).toBe(404);
  expect((await r.json()).code).toBeUndefined();
});

// #2687 (c): a relay frame that parses as JSON but isn't a frame object. `null` used to reach `f.t`,
// throw inside the async onFrame and, unhandled, end the connector process (Bun 1.3.11 exits 1 on an
// unhandled rejection). The real Connector runs in its own process (connector-frames-run.ts) against
// a loopback relay; the test reads its exit code and the replies it sends.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Server, ServerWebSocket } from "bun";
import { join } from "node:path";

const W1 = "f".repeat(64);
type Out = { t: string; id: string; status?: number; chunk?: string };

let relay: Server<undefined>;
let sock: ServerWebSocket<undefined> | null = null;
const frames: Out[] = [];
let opened = 0, closed = 0;
let proc: ReturnType<typeof Bun.spawn> & { stdin: import("bun").FileSink };

beforeAll(async () => {
  relay = Bun.serve({ hostname: "127.0.0.1", port: 0,
    fetch: (req, s) => (s.upgrade(req) ? undefined : new Response("no", { status: 400 })),
    websocket: {
      open: (ws: ServerWebSocket<undefined>) => { sock = ws; opened++; },
      message: (_ws, raw) => { try { frames.push(JSON.parse(String(raw)) as Out); } catch { /* not ours */ } },
      close: () => { closed++; },
    } });
  proc = Bun.spawn([process.execPath, join(import.meta.dir, "connector-frames-run.ts"), "ws://127.0.0.1:" + relay.port + "/v1/connect", W1],
    { env: { ...process.env }, stdin: "pipe", stdout: "pipe", stderr: "pipe" }) as typeof proc;
  for (let i = 0; i < 250 && !sock && proc.exitCode === null; i++) await Bun.sleep(20);
});

afterAll(async () => {
  if (proc.exitCode === null) proc.stdin.end(); // stdin EOF ends the runner
  await Promise.race([proc.exited, Bun.sleep(5_000)]);
  relay.stop(true);
  expect(proc.exitCode).not.toBeNull(); // nothing left running
});

async function answered(id: string) {
  for (let i = 0; i < 150 && proc.exitCode === null; i++) {
    if (frames.some((f) => f.id === id && f.t === "end")) return frames.filter((f) => f.id === id);
    await Bun.sleep(20);
  }
  return null;
}
const req = (id: string) => JSON.stringify({ t: "req", id, workspace: W1, idToken: "not-a-token", body: { project: W1, op: "factories" } });

describe("the connector ignores relay frames that aren't frame objects", () => {
  test("null, numbers, arrays, strings and booleans: the process stays up and still answers the next request on the same socket", async () => {
    expect(opened).toBe(1);
    for (const bad of ["null", "5", "[]", '"x"', "true", "[null]"]) sock!.send(bad);
    sock!.send(req("r1"));
    const r1 = await answered("r1");
    expect(r1?.map((f) => [f.t, f.status ?? null])).toEqual([["head", 401], ["data", null], ["end", null]]);
    sock!.send("null");
    sock!.send(req("r2"));
    expect((await answered("r2"))?.[0]?.status).toBe(401);
    await Bun.sleep(300);
    expect([proc.exitCode, opened, closed]).toEqual([null, 1, 0]);
  }, 20_000);

  test("stdin EOF still ends it cleanly", async () => {
    proc.stdin.end();
    expect(await Promise.race([proc.exited, Bun.sleep(5_000).then(() => "running")])).toBe(0);
  }, 10_000);
});

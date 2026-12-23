// Stands in for `next dev` in webService tests. Loopback only, on the port the
// test chose. It never outlives the test: it exits when its stdin closes (the
// test ends it, or the test runner died), on a "signal" the test delivers over
// /__signal, and after a hard lifetime. Agent shells cannot send real signals
// to their own children, so the test's signaller uses /__signal instead.
//
//   bun fakeNext.ts --port N --project ID [--mode ok|bridge503|never-ready|ignore-int|listed]
//
// Mode listed serves the projects in LM_PROJECTS_FILE, read on every request as the app does.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i < 0 ? undefined : process.argv[i + 1];
};
const port = Number(arg("--port"));
const project = arg("--project") ?? "";
const mode = arg("--mode") ?? "ok";
if (!Number.isInteger(port) || port <= 0 || port === 3410) throw new Error("fakeNext needs a test port other than 3410");

const base = "http://127.0.0.1:" + port;
const projects = () => mode !== "listed" ? [{ id: project, name: "Fixture" }] :
  Object.entries(JSON.parse(readFileSync(process.env.LM_PROJECTS_FILE!, "utf8")) as Record<string, string>)
    .map(([name, path]) => ({ id: createHash("sha256").update(path).digest("hex"), name }));
let interrupts = 0;
const exit = (code: number) => setTimeout(() => process.exit(code), 20);

// A line a redacted log tail must hide.
console.log("fake next dev ready on " + base + " Authorization: Bearer fixture-token-0123456789abcdef");

Bun.serve({
  hostname: "127.0.0.1",
  port,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/__signal" && req.method === "POST") {
      const signal = url.searchParams.get("signal");
      if (signal === "SIGINT") {
        interrupts++;
        if (mode !== "ignore-int") exit(130);
      } else if (signal === "SIGTERM") exit(143);
      else if (signal === "SIGKILL") exit(137);
      return Response.json({ signal, interrupts });
    }
    if (url.pathname === "/" && req.method === "GET")
      return mode === "never-ready" ? new Response("compiling", { status: 503 }) : new Response("<html>fixture</html>");
    if (url.pathname === "/api/factory" && req.method === "POST") {
      const h = req.headers;
      if (h.get("origin") !== base || h.get("x-factory") !== "1" || h.get("host") !== "127.0.0.1:" + port)
        return Response.json({ error: "Local origin required." }, { status: 403 });
      if (h.get("content-type") !== "application/json") return new Response(null, { status: 415 });
      const body = await req.json().catch(() => null) as { op?: string; project?: string } | null;
      if (body?.op === "projects") return Response.json(projects());
      if (body?.op === "factories" && projects().some((p) => p.id === body.project))
        return mode === "bridge503"
          ? Response.json({ error: "No private lm registration. Check lm agents status in this project." }, { status: 503 })
          : Response.json({ status: "ok", factories: [] });
      return Response.json({ error: "Unknown project." }, { status: 404 });
    }
    return new Response(null, { status: 404 });
  },
});

// Hard limit, even if the test never closes stdin.
setTimeout(() => process.exit(3), 90_000);
// Stdin EOF: the test ended this fixture, or the runner is gone.
(async () => {
  for await (const _ of Bun.stdin.stream()) { /* keep reading */ }
  process.exit(0);
})();

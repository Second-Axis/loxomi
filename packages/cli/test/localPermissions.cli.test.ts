import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hasLocalSandbox } from "@secondaxis/core";

// Exercise the real command, provider adapter, dispatcher and OS boundary.
// The loopback server supplies deterministic replies. No account or API key.
test.skipIf(!hasLocalSandbox)("local CLI runs authorized sandboxed Python without a review round trip or a human prompt", async () => {
  const home = mkdtempSync(join(tmpdir(), "cli-permissions-"));
  const root = join(home, "project");
  const command = "python3 -c 'print(6 * 7)'";
  const requests: string[] = [];
  const results: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      const body = await req.json() as {
        messages: { role: string; content: string }[];
        tools: { function: { name: string } }[];
      };
      const review = body.tools.length === 0;
      const last = body.messages.at(-1)!;
      if (last.role === "tool") results.push(last.content);
      requests.push(review ? "review" : "main");
      const call = (name: string, args: object) => ({
        tool_calls: [{ index: 0, id: "call-" + requests.length, type: "function",
          function: { name, arguments: JSON.stringify(args) } }],
      });
      const delta = review ? { content: "ALLOW" }
        : requests.length === 1 ? call("bash", { command, _intent: "Calculate a product" })
        : results.length === 1 ? call("approval_history", {})
        : { content: "Complete." };
      const finish_reason = "tool_calls" in delta ? "tool_calls" : "stop";
      const data = JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] });
      return new Response("data: " + data + "\n\ndata: [DONE]\n\n", {
        headers: { "Content-Type": "text/event-stream" },
      });
    },
  });
  try {
    mkdirSync(root);
    mkdirSync(join(home, ".codex"));
    writeFileSync(join(home, ".codex/config.toml"),
      'sandbox_mode="workspace-write"\napproval_policy="on-request"\napprovals_reviewer="auto_review"');
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, "../src/main.ts"),
      "run", "--mode", "legacy", "-p", "Compute six times seven", "--user", "owner", "--workspace", root], {
      cwd: root, stdin: "ignore", stdout: "pipe", stderr: "pipe",
      env: { HOME: home, TMPDIR: home, PATH: "/usr/bin:/bin:/opt/homebrew/bin",
        SECONDAXIS_PROVIDER: "openai-compatible", SECONDAXIS_MODEL: "fixture",
        SECONDAXIS_BASE_URL: "http://127.0.0.1:" + server.port + "/v1", SECONDAXIS_API_KEY: "test-only" },
    });
    const timer = setTimeout(() => proc.kill(), 12_000);
    try {
      const [out, err, status] = await Promise.all([
        new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
      ]);
      expect(status, err + out).toBe(0);
      expect(requests, out).toEqual(["main", "main", "main"]);
      expect(results[0]?.trim()).toBe("42");
      expect(results[1]).not.toContain("ext.permission.review");
      expect(results[1]).not.toContain("approval.requested");
      expect(results[1]).not.toContain("python3");
    } finally {
      clearTimeout(timer);
    }
  } finally {
    server.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
}, 15_000);

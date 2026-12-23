import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hosts, launcher, reason, startArgs, toolPath, type Run } from "../../src/lm";

function checkout() {
  const root = mkdtempSync(join(tmpdir(), "lm-desktop-root-"));
  mkdirSync(join(root, "packages", "cli", "src"), { recursive: true });
  writeFileSync(join(root, "packages", "cli", "src", "main.ts"), "");
  writeFileSync(join(root, "loxomi"), "#!/bin/sh\n");
  chmodSync(join(root, "loxomi"), 0o755);
  return root;
}

test("runs the checkout's own launcher in the project directory", async () => {
  const root = checkout();
  const calls: { file: string; args: string[]; cwd: string }[] = [];
  const answers: Record<string, { code: number; stdout: string; stderr: string }> = {
    status: { code: 0, stdout: JSON.stringify([{ name: "orchestrator" }, { name: "setup" }]), stderr: "" },
    start: { code: 0, stdout: "Loxomi agent host is running.\n", stderr: "" },
    stop: { code: 0, stdout: "Agent host stopped.\n", stderr: "" },
  };
  const run: Run = async (file, args, o) => { calls.push({ file, args, cwd: o.cwd }); return answers[args[1]!]!; };
  const hosts = new Hosts(() => root, () => ["--local-only"], run, () => ({ PATH: "/bin" }));
  expect(await hosts.status("/p")).toEqual({ state: "running", agents: 2 });
  expect(await hosts.start("/p")).toBe("Loxomi agent host is running.");
  expect(await hosts.stop("/p")).toBe("Agent host stopped.");
  expect(calls.map(c => [c.file, c.args.join(" "), c.cwd])).toEqual([
    [join(root, "loxomi"), "agents status", "/p"],
    [join(root, "loxomi"), "agents start --local-only", "/p"],
    [join(root, "loxomi"), "agents stop", "/p"],
  ]);
});

test("status: an offline host is stopped; anything else is an error with the CLI's words", async () => {
  const root = checkout();
  let out = { code: 1, stdout: "error: Run lm agents start in this workspace first.\n", stderr: "" };
  const hosts = new Hosts(() => root, () => [], async () => out, () => ({}));
  expect(await hosts.status("/p")).toEqual({ state: "stopped", detail: "Run lm agents start in this workspace first." });
  out = { code: 1, stdout: "error: Unable to connect. Is the computer able to access the url?\n", stderr: "" };
  expect((await hosts.status("/p")).state).toBe("stopped");
  out = { code: 1, stdout: "", stderr: "\x1b[31merror: Invalid local server\x1b[0m\n    at foo (x.ts:1)\n" };
  expect(await hosts.status("/p")).toEqual({ state: "error", detail: "Invalid local server" });
  out = { code: 1, stdout: "", stderr: "error: Host did not become ready." };
  await expect(hosts.start("/p")).rejects.toThrow("Host did not become ready.");
});

test("a folder that isn't an LM checkout is refused before anything runs", () => {
  expect(() => launcher(mkdtempSync(join(tmpdir(), "lm-desktop-empty-")))).toThrow("No LM checkout");
});

test("tool PATH adds bun and Homebrew without dropping what was there", () => {
  const p = toolPath("/custom/bin:/usr/bin", "/Users/me").split(":");
  expect(p[0]).toBe("/custom/bin");
  expect(p).toContain("/Users/me/.bun/bin");
  expect(p).toContain("/opt/homebrew/bin");
  expect(p.filter(x => x === "/usr/bin").length).toBe(1);
});

test("host start options pass only the CLI's own flags", () => {
  expect(startArgs("--local-only --port 47391")).toEqual(["--local-only", "--port", "47391"]);
  expect(startArgs("")).toEqual([]);
  expect(() => startArgs("--evil")).toThrow("Unsupported");
  expect(() => startArgs("--port")).toThrow("Unsupported");
  expect(reason({ stdout: "", stderr: "" })).toBe("The LM command failed.");
});

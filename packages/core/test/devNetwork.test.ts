import { afterEach, expect, test } from "bun:test";
import { accessSync, constants, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { developmentNetwork, hasLocalSandbox, localSandbox, trustedCaPaths } from "../src/agent/sandbox";
import { LocalWorkspace, stopBackground } from "../src/agent/workspace";

const repo = resolve(import.meta.dir, "../../..");
// Some CI and agent sandboxes forbid signalling even our own child groups.
const canSignalGroups = (() => {
  if (process.platform === "win32") return false;
  const child = Bun.spawn(["sleep", "2"], { detached: true, stdout: "ignore", stderr: "ignore" });
  try {
    process.kill(-child.pid, "SIGKILL");
    return true;
  } catch {
    return false;
  }
})();
afterEach(() => { stopBackground(undefined, "SIGKILL"); });

test("the development profile allows general outbound internet, system DNS and TLS and loopback-only listeners", () => {
  // Any remote host and port over IP, not just registries on 80/443.
  expect(developmentNetwork).toContain('(allow network-outbound (remote ip "*:*"))');
  expect(developmentNetwork).not.toMatch(/remote tcp "\*:(80|443)"/);
  expect(developmentNetwork).toContain('(allow network-bind network-inbound (local ip "localhost:*"))');
  expect(developmentNetwork).toContain('"com.apple.trustd"');
  expect(developmentNetwork).toContain('"com.apple.dnssd.service"');
  // No blanket network grant (which would open every Unix socket), no
  // non-loopback listener, only the resolver socket, no credential locations.
  expect(developmentNetwork).not.toMatch(/\(allow network[*-]?\w*\)|\(allow network-outbound\)\s*$|local ip "\*:|network-inbound \(remote/m);
  expect(developmentNetwork.match(/network-outbound \(literal "[^"]+"\)/g)).toEqual(['network-outbound (literal "/private/var/run/mDNSResponder")']);
  expect(developmentNetwork).not.toMatch(/unix-socket|docker\.sock|SSH_AUTH_SOCK|subpath "\/private\/var\/run"\)/);
  expect(developmentNetwork).not.toMatch(/\.ssh|\.aws|\.npmrc|\.netrc|Users|HOME/);
});

test.skipIf(!hasLocalSandbox)("only a writable sandbox asked for development network gets it", () => {
  expect(localSandbox("workspace-write")!.network).toBe("none");
  expect(localSandbox("read-only", [], undefined, "development")!.network).toBe("none");
  expect(localSandbox("workspace-write", [], undefined, "development")!.network).toBe("development");
});

test.skipIf(!hasLocalSandbox)("both Homebrew prefixes are fixed toolchain paths, offline and online", () => {
  const root = mkdtempSync(join(tmpdir(), "loxomi-prefix-"));
  try {
    for (const sandbox of [localSandbox("workspace-write")!, localSandbox("workspace-write", [], undefined, "development")!]) {
      const run = sandbox.launch(root, "true", { kind: "user", id: "owner" });
      try {
        const profile = run.argv[run.argv.indexOf("-p") + 1]!;
        // Apple silicon uses /opt/homebrew, Intel Macs /usr/local. Same rights for both.
        for (const prefix of ["/opt/homebrew", "/usr/local"])
          for (const dir of ["Cellar", "bin", "lib", "opt"]) expect(profile, sandbox.network).toContain(`(subpath "${prefix}/${dir}")`);
        // A fixed list of system directories, never the caller's PATH.
        expect(run.env.PATH!.split(":").slice(1)).toEqual(["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"]);
      } finally { run.dispose?.(); }
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("owner CA settings pass through only for readable, non-credential paths", () => {
  const saved = { ...process.env };
  try {
    process.env.SSL_CERT_FILE = join(repo, "package.json");
    process.env.NODE_EXTRA_CA_CERTS = "/definitely/missing.pem";
    process.env.REQUESTS_CA_BUNDLE = "relative.pem";
    // A linked worktree has a .git file, not a .git directory.
    process.env.CURL_CA_BUNDLE = join(repo, ".gitignore");
    expect(Object.keys(trustedCaPaths("/nonexistent-home")).sort()).toEqual(["CURL_CA_BUNDLE", "SSL_CERT_FILE"]);
    // Inside a HOME, a dot-directory is never opened.
    expect(Object.keys(trustedCaPaths(repo))).toEqual(["SSL_CERT_FILE"]);
  } finally {
    for (const key of ["SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE"]) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
});

test.skipIf(process.platform === "win32")("a background server outlives its command, can be stopped by PID, and never blocks output", async () => {
  const ws = new LocalWorkspace(repo, "bg");
  const t0 = performance.now();
  // Output from the background job holds the pipes open; the call still returns.
  const started = await ws.exec("(sleep 30; echo late) & echo $!", { timeoutMs: 10_000 });
  expect(performance.now() - t0).toBeLessThan(3000);
  const pid = Number(started.stdout.trim());
  expect(pid).toBeGreaterThan(0);
  const [pgid] = ws.background();
  expect(ws.background()).toHaveLength(1);
  // The agent is told how to stop it.
  expect(started.stderr).toContain(`kill -- -${pgid}`);
  // Another root does not see it.
  expect(new LocalWorkspace(join(repo, "packages"), "other").background()).toEqual([]);
  // An untracked PID falls through to the shell and is not signalled by the harness.
  expect((await ws.exec("kill 99999999")).code).not.toBe(0);
  if (!canSignalGroups) return;
  expect((await ws.exec(`kill -- -${pgid}`)).code).toBe(0);
  for (let i = 0; i < 40 && ws.background().length; i++) await Bun.sleep(100);
  expect(ws.background()).toEqual([]);
});

const psWorks = (() => {
  try {
    return Bun.spawnSync(["/bin/ps", "-o", "pgid=", "-p", String(process.pid)]).exitCode === 0;
  } catch {
    return false;
  }
})();

test.skipIf(!canSignalGroups || !psWorks)("kill with the PID printed by $! stops a tracked background job", async () => {
  const ws = new LocalWorkspace(repo, "bg-pid");
  const pid = Number((await ws.exec("sleep 30 > /dev/null 2>&1 & echo $!")).stdout.trim());
  expect(ws.background()).toHaveLength(1);
  expect((await ws.exec(`kill -TERM ${pid}`)).code).toBe(0);
  for (let i = 0; i < 40 && ws.background().length; i++) await Bun.sleep(100);
  expect(ws.background()).toEqual([]);
});

test.skipIf(!canSignalGroups || !psWorks || !Bun.which("perl"))("a stopped command takes along children in their own process group, like timeout starts", async () => {
  const ws = new LocalWorkspace(mkdtempSync(join(tmpdir(), "lm-tree-")));
  const running = (mark: string) => Bun.spawnSync(["pgrep", "-f", "sleep " + mark]).stdout.toString().trim() !== "";
  const own = (mark: string) => `perl -e 'setpgrp; system "sleep ${mark}"'`;
  const [a, b, c] = [61, 62, 63].map(n => n + "." + String(process.pid).padStart(6, "0")) as [string, string, string];
  // The time limit, an interrupted turn and a background job.
  await ws.exec(own(a), { timeoutMs: 500 });
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 500);
  await ws.exec(own(b), { timeoutMs: 10_000, signal: stop.signal }).catch(() => {});
  await ws.exec("(" + own(c) + "; true) & sleep 0.5", { timeoutMs: 10_000 });
  expect(running(c)).toBe(true);
  ws.stopBackground("SIGKILL");
  await Bun.sleep(100);
  expect([a, b, c].map(running)).toEqual([false, false, false]);
});

test.skipIf(!canSignalGroups)("stopping the workspace or host ends background groups", async () => {
  const ws = new LocalWorkspace(repo, "bg2");
  await ws.exec("sleep 30 > /dev/null 2>&1 &");
  expect(ws.background()).toHaveLength(1);
  expect(ws.stopBackground()).toBe(1);
  for (let i = 0; i < 40 && ws.background().length; i++) await Bun.sleep(100);
  expect(ws.background()).toEqual([]);
  // A foreground command leaves nothing behind.
  await ws.exec("echo done");
  expect(ws.background()).toEqual([]);
});

const tmpWritable = (() => {
  try {
    accessSync(tmpdir(), constants.W_OK);
    rmSync(mkdtempSync(join(tmpdir(), "probe-")), { recursive: true });
    return true;
  } catch {
    return false;
  }
})();

test.skipIf(!hasLocalSandbox || !tmpWritable)("live: development sandbox serves on loopback; the default sandbox stays offline", async () => {
  const base = mkdtempSync(join(tmpdir(), "dev-net-"));
  try {
    writeFileSync(join(base, "serve.py"), [
      "import socket",
      "s = socket.socket(); s.bind(('127.0.0.1', 0)); s.listen(1)",
      "c = socket.create_connection(s.getsockname()); a, _ = s.accept(); c.sendall(b'ok'); print(a.recv(2).decode())",
    ].join("\n"));
    const dev = new LocalWorkspace(base, "dev", localSandbox("workspace-write", [], undefined, "development"));
    const served = await dev.exec("python3 serve.py", { timeoutMs: 8000 });
    expect(served.stdout.trim(), served.stderr).toBe("ok");
    // Seatbelt cannot refuse wildcard binds; see docs/LOXOMI.md:284.
    // Credentials stay out of reach with network on.
    writeFileSync(join(base, ".env"), "SECRET=1");
    expect((await dev.exec("cat .env")).code).not.toBe(0);
    const offline = new LocalWorkspace(base, "off", localSandbox("workspace-write"));
    const refused = await offline.exec("python3 serve.py", { timeoutMs: 8000 });
    expect(refused.code).not.toBe(0);
    expect(refused.stderr).toContain("Operation not permitted");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}, 30_000);

// Nested sandboxes (CI runners, agent shells) may refuse sandbox_apply.
const sandboxApplies = (() => {
  if (!hasLocalSandbox) return false;
  try {
    return Bun.spawnSync(["/usr/bin/sandbox-exec", "-p", "(version 1)(allow default)", "/usr/bin/true"]).exitCode === 0;
  } catch {
    return false;
  }
})();
const lanAddress = (() => {
  for (const list of Object.values(require("node:os").networkInterfaces() as Record<string, { family: string; internal: boolean; address: string }[]>)) {
    for (const a of list ?? []) if (a.family === "IPv4" && !a.internal) return a.address;
  }
  return undefined;
})();

test.skipIf(!sandboxApplies || !tmpWritable || !lanAddress)("live: general outbound reaches a non-registry host and port; local Unix sockets stay closed", async () => {
  const base = mkdtempSync(join(tmpdir(), "dev-out-"));
  // A plain TCP service on a non-loopback address and an arbitrary port,
  // outside the sandbox: neither a registry nor HTTP(S).
  const tcp = Bun.listen({ hostname: lanAddress!, port: 0, socket: { open(s) { s.write("pong"); s.end(); }, data() {} } });
  const sockPath = join(base, "daemon.sock");
  const unix = Bun.listen({ unix: sockPath, socket: { open(s) { s.write("leak"); s.end(); }, data() {} } });
  try {
    expect(tcp.port === 80 || tcp.port === 443).toBe(false);
    const dev = new LocalWorkspace(base, "out", localSandbox("workspace-write", [], undefined, "development"));
    const reached = await dev.exec(`python3 -c 'import socket;print(socket.create_connection(("${lanAddress}", ${tcp.port}), 5).recv(4).decode())'`, { timeoutMs: 10_000 });
    expect(reached.stdout.trim(), reached.stderr).toBe("pong");
    // A local daemon socket is not part of internet access.
    const leaked = await dev.exec(`python3 -c 'import socket;s=socket.socket(socket.AF_UNIX);s.connect("${sockPath}");print(s.recv(4).decode())'`, { timeoutMs: 10_000 });
    expect(leaked.stdout).not.toContain("leak");
    expect(leaked.code).not.toBe(0);
    // The default and read-only sandboxes stay offline.
    for (const off of [localSandbox("workspace-write"), localSandbox("read-only", [], undefined, "development")]) {
      const blocked = await new LocalWorkspace(base, "off", off).exec(`python3 -c 'import socket;socket.create_connection(("${lanAddress}", ${tcp.port}), 5)'`, { timeoutMs: 10_000 });
      expect(blocked.code).not.toBe(0);
    }
  } finally {
    tcp.stop(true);
    unix.stop(true);
    rmSync(base, { recursive: true, force: true });
  }
}, 30_000);

// Optional macOS user service. Keep command arguments separate so workspace
// paths are never evaluated as shell input. Only use existing login stores.
import { existsSync, mkdirSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { workerAccess, workspaceId } from "./agentStore";
import { label, engine, tags, hostSettings } from "./accounts";
import type { Engine } from "@secondaxis/core";

/** A workspace keeps the same local webhook URL across restarts. */
export const hostPort = (workspace: string) => 20000 + (parseInt(workspace.slice(0, 8), 16) % 25000);

export function hostArgs(args: string[], cwd = process.cwd()) {
  const forwarded: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--watch-agents" || arg === "--local-only" || arg === "--native-tools") {
      forwarded.push(arg);
      continue;
    }
    const value = args[++i];
    if (!value || value.startsWith("-")) throw new Error("Missing host option value");
    switch (arg) {
      case "--parallel-workers":
        if (!/^[1-9]\d*$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error("Invalid parallel worker count");
        break;
      case "--default-access":
        if (forwarded.includes(arg)) throw new Error("Specify --default-access once");
        workerAccess(value);
        break;
      case "--port":
        if (!/^\d{1,5}$/.test(value) || Number(value) > 65535) throw new Error("Invalid port");
        break;
      case "--prefer":
        engine(value);
        break;
      case "--mode":
        if (forwarded.includes(arg)) throw new Error("Specify --mode once");
        if (value !== "auto") engine(value);
        break;
      case "--tags":
        if (!tags(value).length) throw new Error("Tags required");
        break;
      case "--account":
        label(value);
        break;
      case "--claude-model":
      case "--codex-model":
        if (!/^[\w.-]{1,70}$/.test(value) || /^sk-/i.test(value)) throw new Error("Invalid model ID");
        break;
      default:
        throw new Error("Unknown agent host option");
    }
    forwarded.push(arg, value);
  }
  const port = hostPort(workspaceId(cwd));
  return [
    process.execPath,
    "--no-env-file",
    resolve(import.meta.dir, "main.ts"),
    "serve",
    "--agents",
    ...forwarded,
    ...(forwarded.includes("--port") ? [] : ["--port", String(port)]),
  ];
}
/** The one provider a host started with these options may run, or undefined when --mode leaves it open.
 *  Read it only from options hostArgs accepted. */
export function hostMode(args: string[]): Engine | undefined {
  const i = args.indexOf("--mode");
  return i < 0 || args[i + 1] === "auto" ? undefined : engine(args[i + 1]);
}
const escapeXML = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
export function service(cwd: string, args: string[], home = homedir()) {
  const id = "dev.loxomi.agents." + workspaceId(cwd);
  const path = join(home, "Library", "LaunchAgents", id + ".plist");
  const argv = hostArgs(args, cwd);
  const text = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${id}</string>
<key>WorkingDirectory</key><string>${escapeXML(resolve(cwd))}</string>
<key>ProgramArguments</key><array>${argv.map((s) => "<string>" + escapeXML(s) + "</string>").join("")}</array>
<key>KeepAlive</key><true/>
<key>RunAtLoad</key><true/>
<key>ThrottleInterval</key><integer>15</integer>
<key>Umask</key><integer>63</integer>
<key>EnvironmentVariables</key><dict>
<key>PATH</key><string>${escapeXML(process.env.PATH ?? "/usr/bin:/bin")}</string>
<key>HOME</key><string>${escapeXML(home)}</string>
${Object.entries(hostSettings()).map(([k, v]) => "<key>" + k + "</key><string>" + escapeXML(v) + "</string>\n").join("")}</dict></dict></plist>
`;
  return { id, path, text };
}
export function serviceCommand(cwd: string, args: string[], action: "install" | "uninstall" | "stop" | "start") {
  if (process.platform !== "darwin" || !process.getuid) throw new Error("Login services require macOS.");
  const domain = "gui/" + process.getuid();
  const { id, path, text } = service(cwd, args);
  const run = (...a: string[]) =>
    Bun.spawnSync(["/bin/launchctl", ...a], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;
  if (action === "install") {
    mkdirSync(join(homedir(), "Library", "LaunchAgents"), { recursive: true });
    writeFileSync(path, text, { flag: "wx", mode: 0o600 });
    if (!run("bootstrap", domain, path)) {
      unlinkSync(path);
      throw new Error("launchctl did not load the Loxomi agent host.");
    }
  } else {
    if (!existsSync(path) || !readFileSync(path, "utf8").includes("<key>Label</key><string>" + id + "</string>"))
      throw new Error("No matching Loxomi login service.");
    const loaded = run("print", domain + "/" + id);
    if (action === "start") {
      if (!loaded && !run("bootstrap", domain, path))
        throw new Error("Could not restart the Loxomi login service.");
      return;
    }
    if (loaded && !run("bootout", domain + "/" + id))
      throw new Error("Could not stop the login service.");
    if (action === "uninstall") unlinkSync(path);
  }
}

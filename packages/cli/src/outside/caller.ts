// Which process on this computer is at the other end of a connection to the host, and whether an LM agent started it
// (task 884). An agent's shell could find a connection's key in a client's settings. So a call to /mcp from a process
// below an LM host is refused, whatever key it has.
//
// What stays open: a process that an agent started and that then left its parents looks like any other program of this user
// if it cleared its environment, and without that if it is one of macOS's own, such as curl, because macOS hides theirs. It
// is the same limit that the owner's key has (task 504). A shell in LM's sandbox can't use it: the host's port is closed there.
import { readdirSync, readFileSync, readlinkSync } from "node:fs";
import { AGENT_MARK, ancestry, LM } from "../underAgent";

const run = async (cmd: string[]) => {
  const child = Bun.spawn(cmd, { stdin: "ignore", stdout: "pipe", stderr: "ignore", env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin", LC_ALL: "C" } });
  const text = await new Response(child.stdout).text();
  await child.exited;
  return text;
};

/** The processes that hold the client's end. */
async function holders(clientPort: number, hostPort: number): Promise<number[]> {
  if (process.platform === "linux") {
    const hex = (port: number) => port.toString(16).toUpperCase().padStart(4, "0");
    const line = readFileSync("/proc/net/tcp", "utf8").split("\n").map((l) => l.trim().split(/\s+/))
      .find((f) => f[1] === "0100007F:" + hex(clientPort) && f[2] === "0100007F:" + hex(hostPort));
    const socket = line && "socket:[" + line[9] + "]";
    return !socket ? [] : readdirSync("/proc").filter((pid) => /^\d+$/.test(pid)).filter((pid) => {
      try { return readdirSync("/proc/" + pid + "/fd").some((fd) => { try { return readlinkSync("/proc/" + pid + "/fd/" + fd) === socket; } catch { return false; } }); }
      catch { return false; }
    }).map(Number);
  }
  const found: number[] = [];
  let pid = 0;
  for (const line of (await run(["/usr/sbin/lsof", "-nP", "-a", "-iTCP@127.0.0.1:" + clientPort, "-Fpn"])).split("\n"))
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line === "n127.0.0.1:" + clientPort + "->127.0.0.1:" + hostPort) found.push(pid);
  return found;
}
const marked = async (pid: number) => {
  if (process.platform === "linux") try { return readFileSync("/proc/" + pid + "/environ", "utf8").split("\0").some((e) => e.startsWith(AGENT_MARK + "=")); } catch { return false; }
  return (await run(["/bin/ps", "-Eww", "-o", "command=", "-p", String(pid)])).includes(" " + AGENT_MARK + "=");
};

/** `lm mcp` is LM's own code, but the person's client starts it. */
const CLIENT = /\/packages\/cli\/src\/main\.ts mcp(?:\s|$)/;
/** The remote connector, which a host starts itself. An agent's shell is never a direct child of a host by this name. */
const CONNECTOR = /\/packages\/cli\/src\/remoteConnectorChild\.ts(?:\s|$)/;

/** The server of LM's page, by the name that Next gives it. Its owner signs in there with the key of task 504. */
const PAGE = /^next-server \(v[\d.]+\)/;

/** Whether these processes, the caller first and then its parents, are an LM agent's. */
export function agentsProcess(commands: string[]): boolean {
  const above = CLIENT.test(commands[0] ?? "") ? commands.slice(1) : commands;
  if (CONNECTOR.test(above[0] ?? "") && LM.test(above[1] ?? "")) return above.slice(2).some((c) => LM.test(c));
  return above.some((c) => LM.test(c));
}

/** True when an LM agent started the caller, and also when nobody can say who it is.
 *  settings: a change in Settings, which LM's page makes for its owner wherever its server was started. */
export async function agentCalls(clientPort: number, hostPort: number, settings = false): Promise<boolean> {
  try {
    const pids = await holders(clientPort, hostPort);
    if (!pids.length) return true;
    const list = await run(["/bin/ps", "-axo", "pid=,ppid=,command="]);
    for (const pid of pids) {
      const commands = ancestry(list, pid);
      if (settings && PAGE.test(commands[0] ?? "")) continue;
      if (!commands.length || agentsProcess(commands) || await marked(pid)) return true;
    }
    return false;
  } catch { return true; }
}

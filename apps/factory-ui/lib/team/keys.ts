// The Google sign-in of each joined team: one refresh token per team, in this person's macOS Keychain and in no file.
// macOS's own `security` command writes it, so every LM.app version reads it back without a question, and it takes the
// value on stdin, where no process list shows it. Losing one means signing in with Google again, without a new code.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface TeamKeys {
  get(team: string): Promise<string | undefined>;
  /** false: it will be gone when the server stops. */
  set(team: string, value: string): Promise<boolean>;
  delete(team: string): Promise<void>;
}

/** LM_TEAMS_SECURITY: a stand-in for macOS's command. LM.app passes it on in tests only, which must never ask on the screen of the Mac they run on. */
const SERVICE = "dev.loxomi.team-signin", STAND_IN = process.env.LM_TEAMS_SECURITY, TOOL = STAND_IN || "/usr/bin/security";
const TEAM = /^[0-9a-f]{64}$/, VALUE = /^[A-Za-z0-9._~/+=-]{8,2048}$/;
/** A locked keychain can wait for a person. A page never does. */
const LIMIT_MS = 10_000;

function security(args: string[], input?: string): Promise<string | undefined> {
  return new Promise(done => {
    const child = spawn(TOOL, args, { stdio: ["pipe", "pipe", "ignore"] });
    let out = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), LIMIT_MS);
    child.stdout.on("data", (b: Buffer) => { out += b.toString("utf8"); });
    child.stdin.on("error", () => {});
    child.once("error", () => { clearTimeout(timer); done(undefined); });
    child.once("close", code => { clearTimeout(timer); done(code === 0 ? out : undefined); });
    child.stdin.end(input ?? "");
  });
}

/** macOS asks with a dialog where a home has no keychain, so nothing is asked there and the sign-in lasts as long as the server. */
export class KeychainKeys implements TeamKeys {
  private kept = new Map<string, string>();
  constructor(private home = homedir()) {}
  private get usable() { return !!STAND_IN || process.platform === "darwin" && existsSync(join(this.home, "Library", "Keychains")); }

  async get(team: string) {
    const kept = this.kept.get(team);
    if (kept || !TEAM.test(team) || !this.usable) return kept;
    const value = (await security(["find-generic-password", "-s", SERVICE, "-a", team, "-w"]))?.trim();
    if (!value || !VALUE.test(value)) return;
    this.kept.set(team, value);
    return value;
  }
  async set(team: string, value: string) {
    if (!TEAM.test(team) || !VALUE.test(value)) return false;
    this.kept.set(team, value);
    if (!this.usable) return false;
    // -i reads commands from stdin and exits with 0 whatever they did, so what is kept is read back.
    await security(["-i"], `add-generic-password -U -s "${SERVICE}" -a "${team}" -l "LM team sign-in" -w "${value}"\n`);
    return (await security(["find-generic-password", "-s", SERVICE, "-a", team, "-w"]))?.trim() === value;
  }
  async delete(team: string) {
    this.kept.delete(team);
    if (TEAM.test(team) && this.usable) await security(["delete-generic-password", "-s", SERVICE, "-a", team]);
  }
}

// The relay host's EC2 user data: pinned, checksum-verified binaries; TLS by Caddy;
// relay closed unless OAuth client id AND connector hashes are both given; never a secret.
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { scratch } from "./tmp";

const root = join(import.meta.dir, "..", "..", "..");
const script = join(root, "packages/remote/scripts/relay-userdata.mjs");
const NODE: string = Bun.which("node") ?? ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/usr/bin/node"].find(p => existsSync(p))
  ?? (() => { throw new Error("node is required"); })();
const BASE = { RELAY_HOSTNAME: "relay.corp.example.com", REMOTE_ALLOWED_ORIGIN: "https://main.abc.amplifyapp.com", REMOTE_WORKSPACE_DOMAIN: "corp.example.com" };
const HASH = "a".repeat(64);
const CONNECTORS = JSON.stringify([{ id: "home", secretSha256: HASH, workspaces: [{ id: "b".repeat(64), name: "Loxomi" }] }]);

function gen(env: Record<string, string>) {
  const dir = scratch("ud-");
  const bundle = join(dir, "relay.js");
  writeFileSync(bundle, "console.log('relay');\n");
  const out = join(dir, "user-data.sh");
  const p = Bun.spawnSync([NODE, script, bundle, out], { env: { PATH: "/usr/bin:/bin", ...env } });
  return { code: p.exitCode, err: p.stderr.toString(), text: existsSync(out) ? readFileSync(out, "utf8") : "" };
}

describe("relay host user data", () => {
  test("closed by default: no relay config, Caddy answers 503, binaries pinned and verified", () => {
    const r = gen(BASE);
    expect(r.code).toBe(0);
    expect(r.text).not.toContain("relay.env <<");
    expect(r.text).toContain("relay stays closed");
    expect(r.text).toContain("ConditionPathExists=/etc/loxomi-relay/relay.env");
    expect(r.text).toContain('respond "Factory relay unavailable." 503');
    expect(r.text).toMatch(/sha256sum -c -/);
    expect(r.text).toMatch(/sha512sum -c -/);
    expect(r.text).toContain("relay.corp.example.com {");
    expect(r.text).not.toMatch(/ssh|authorized_keys|iam|aws /i);
    expect(Bun.spawnSync(["bash", "-n", "-c", r.text]).exitCode).toBe(0);
  });
  test("configured: env carries only public values and the connector hash", () => {
    const r = gen({ ...BASE, REMOTE_GOOGLE_CLIENT_ID: "1-x.apps.googleusercontent.com", REMOTE_CONNECTORS: CONNECTORS });
    expect(r.code).toBe(0);
    expect(r.text).toContain("REMOTE_ALLOWED_ORIGIN=\"https://main.abc.amplifyapp.com\"");
    expect(r.text).toContain("REMOTE_HOST=127.0.0.1");
    expect(r.text).toContain(HASH);
    expect(Bun.spawnSync(["bash", "-n", "-c", r.text]).exitCode).toBe(0);
  });
  test("several origins go in as one comma-separated value; one origin's output is unchanged; one bad entry fails", () => {
    const set = { ...BASE, REMOTE_GOOGLE_CLIENT_ID: "1-x.apps.googleusercontent.com", REMOTE_CONNECTORS: CONNECTORS };
    const one = gen(set), two = gen({ ...set, REMOTE_ALLOWED_ORIGIN: BASE.REMOTE_ALLOWED_ORIGIN + ", https://lm.corp.example.com" });
    expect(two.code).toBe(0);
    expect(two.text).toBe(one.text.replace('REMOTE_ALLOWED_ORIGIN="https://main.abc.amplifyapp.com"', 'REMOTE_ALLOWED_ORIGIN="https://main.abc.amplifyapp.com,https://lm.corp.example.com"'));
    expect(Bun.spawnSync(["bash", "-n", "-c", two.text]).exitCode).toBe(0);
    for (const bad of ["", "http://lm.corp.example.com", "https://lm.corp.example.com/", "https://*.corp.example.com"])
      expect(gen({ ...set, REMOTE_ALLOWED_ORIGIN: BASE.REMOTE_ALLOWED_ORIGIN + "," + bad }).code).toBe(1);
  });
  test("refuses partial config, raw secrets, http origins and bad hostnames", () => {
    expect(gen({ ...BASE, REMOTE_GOOGLE_CLIENT_ID: "1-x.apps.googleusercontent.com" }).code).toBe(1);
    expect(gen({ ...BASE, REMOTE_CONNECTORS: CONNECTORS }).code).toBe(1);
    const raw = JSON.stringify([{ id: "home", secretSha256: "not-a-hash-but-the-secret-itself", workspaces: [] }]);
    expect(gen({ ...BASE, REMOTE_GOOGLE_CLIENT_ID: "1-x.apps.googleusercontent.com", REMOTE_CONNECTORS: raw }).code).toBe(1);
    expect(gen({ ...BASE, REMOTE_ALLOWED_ORIGIN: "http://main.abc.amplifyapp.com" }).code).toBe(1);
    expect(gen({ ...BASE, RELAY_HOSTNAME: "relay corp" }).code).toBe(1);
  });
});

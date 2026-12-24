import { expect, test } from "bun:test";
import { shellCommandName } from "../src/shellCommandName";

test("a command is named by its program and what it does", () => {
  for (const [command, name] of [
    ["bun test packages/core 2>&1 | tail -5", "bun test"],
    ["cd /srv/app && timeout 600 bun run typecheck && bun test", "bun run typecheck, then bun test"],
    ["/bin/zsh -lc 'cd /srv/app && npm ci'", "npm ci"],
    ["for i in 1 2 3; do sleep 5; done", "sleep"],
    ["until curl -s localhost:3000; do sleep 1; done", "curl, then sleep"],
    ["docker compose up -d", "docker compose up"],
    ["/usr/bin/git -C /srv/app fetch origin", "git"],
    ["# Don't stop\nswift build; swift test; bun run lint; cargo build", "swift build, then swift test, then bun run lint, then more"],
    ["./scripts/release.sh --now", "a command"],
    ["", "a command"],
  ] as const) expect(shellCommandName(command)).toBe(name);
  expect(shellCommandName(undefined)).toBe("a command");
  expect(shellCommandName(["bash", "-lc", "make build"])).toBe("make build");
});

test("no argument, path, address or token gets into the name, however the command is quoted", () => {
  const token = "sk-live-0123456789";
  for (const command of [
    `API_KEY=${token} bun test`, `export API_KEY="a; ${token}"; bun test`, `curl -H "Authorization: Bearer ${token}; run ${token}" https://x.example/${token}`,
    `git push https://user:${token}@github.com/a/b`, `cat > .env <<EOF\n${token}\nEOF`, `${token}`, `bun ${token}`, `bun run ${token}`, `echo it's; ${token} "x`,
    `sh -c "${token} && bun test"`, `npm test -- --token ${token}`, `psql postgres://me:${token}@db/x`, `$(${token})`, `/opt/${token}/bin run`,
  ]) expect(shellCommandName(command)).not.toContain(token.slice(0, 7));
});

// TESTING.md layer 2: pattern policy + bash parsing.
import { describe, expect, test } from "bun:test";
import { decide, decideBash, splitCommand } from "../src/policy/patterns";
import type { PolicyMap } from "../src/policy/patterns";

const policy: PolicyMap = {
  bash: { "*": "ask", "git status*": "allow", "git push*": "route-to-owner", "rm -rf*": "deny" },
  edit: { "*": "allow", ".env": "deny", "docs/*.md": "allow" },
  "jira:*#write": { "*": "route-to-owner" },
};

describe("pattern decisions", () => {
  test("last matching pattern wins", () => {
    expect(decide(policy, "edit", "src/app.ts")).toBe("allow");
    expect(decide(policy, "edit", ".env")).toBe("deny");
  });

  test("tool keys may themselves be patterns", () => {
    expect(decide(policy, "jira:PROJ#write", "createIssue")).toBe("route-to-owner");
    expect(decide(policy, "jira:OTHER#write", "updateIssue")).toBe("route-to-owner");
  });

  test("no rule → fallback (ask by default)", () => {
    expect(decide(policy, "webfetch", "https://example.com")).toBe("ask");
    expect(decide(policy, "webfetch", "x", "deny")).toBe("deny");
  });
});

describe("bash command matching (parsed, not substring)", () => {
  const rules = policy.bash!;

  test("quoted text never triggers command rules", () => {
    // The classic: a commit message containing "rm -rf" is not an rm.
    expect(decideBash(rules, 'git commit -m "rm -rf everything"')).toBe("ask");
  });

  test("compound commands: any deny denies the whole", () => {
    expect(decideBash(rules, "git status && rm -rf /tmp/x")).toBe("deny");
    expect(decideBash(rules, "git status; git push origin main")).toBe("route-to-owner");
    expect(decideBash(rules, "git status && git status")).toBe("allow");
  });

  test("pipes are segments too", () => {
    expect(decideBash(rules, "cat file | rm -rf -")).toBe("deny");
  });

  test("splitCommand respects quotes", () => {
    expect(splitCommand('echo "a && b" && ls')).toEqual(['echo "a && b"', "ls"]);
    expect(splitCommand("a; b | c || d")).toEqual(["a", "b", "c", "d"]);
  });
});

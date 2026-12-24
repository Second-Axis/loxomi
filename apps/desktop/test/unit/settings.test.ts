import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { earlierCheckout, Settings } from "../../src/settings";

const temp = () => mkdtempSync(join(tmpdir(), "lm-desktop-settings-"));
const built = { lmRoot: "/built", commit: "c", builtAt: "", version: "0.1.0" };
const release = { commit: "c", builtAt: "", version: "0.1.0" };
const none = async () => undefined;
function checkout() {
  const root = temp();
  mkdirSync(join(root, "packages", "cli", "src"), { recursive: true });
  writeFileSync(join(root, "packages", "cli", "src", "main.ts"), "");
  writeFileSync(join(root, "loxomi"), "");
  return root;
}
const saved = (file: string) => JSON.parse(readFileSync(file, "utf8"));

test("which LM runs: environment, then the person's choice, then the build's checkout, then the built-in LM", () => {
  const file = join(temp(), "s.json");
  const s = new Settings(file, built, {});
  expect([s.checkout, s.lmSource, s.port]).toEqual(["/built", "build", 3430]);
  s.setCheckout("/mine");
  expect(new Settings(file, built, {})).toMatchObject({ checkout: "/mine", lmSource: "settings" });
  expect(new Settings(file, release, {})).toMatchObject({ checkout: "/mine", lmSource: "settings" });
  expect(new Settings(file, built, { LM_DESKTOP_LM_ROOT: "/env", LM_DESKTOP_PORT: "3491" })).toMatchObject({ checkout: "/env", lmSource: "environment", port: 3491 });
  expect(new Settings(file, built, { LM_DESKTOP_PORT: "3410" }).port).toBe(3430);
  s.useBuiltin();
  expect([s.checkout, s.lmSource]).toEqual([undefined, "builtin"]);
  s.useBuild();
  expect(new Settings(file, built, {}).lmSource).toBe("build");
  expect(new Settings(file, release, {}).lmSource).toBe("builtin");
});

test("a new install of a release app runs the built-in LM, and later launches don't look for a checkout again", async () => {
  const file = join(temp(), "s.json");
  const s = new Settings(file, release, {});
  await s.start(false, async () => { throw new Error("must not look"); });
  expect([s.checkout, s.lmSource]).toEqual([undefined, "builtin"]);
  expect(saved(file)).toEqual({ version: 1 });
  const again = new Settings(file, release, {});
  await again.start(true, async () => { throw new Error("must not look"); });
  expect(again.lmSource).toBe("builtin");
});

test("a release app over an install from before the built-in LM keeps that install's checkout", async () => {
  // Chosen in Settings.
  const chosen = join(temp(), "s.json"), root = checkout();
  writeFileSync(chosen, JSON.stringify({ lmRoot: root }));
  const a = new Settings(chosen, release, {});
  await a.start(true, async () => { throw new Error("must not look"); });
  expect([a.checkout, a.lmSource]).toEqual([root, "settings"]);
  // Known only to the old app's build: found once, then saved.
  const file = join(temp(), "s.json");
  const b = new Settings(file, release, {});
  await b.start(true, async () => root);
  expect([b.checkout, b.lmSource]).toEqual([root, "adopted"]);
  expect(new Settings(file, release, {}).checkout).toBe(root);
  // Nothing found: the built-in LM.
  const c = new Settings(join(temp(), "s.json"), release, {});
  await c.start(true, none);
  expect(c.lmSource).toBe("builtin");
});

test("an app built with a checkout leaves it for a later release app; choosing the built-in LM wins", async () => {
  const file = join(temp(), "s.json"), root = checkout();
  await new Settings(file, { ...built, lmRoot: root }, {}).start(true, none);
  expect(saved(file)).toEqual({ version: 1, buildRoot: root });
  const next = new Settings(file, release, {});
  await next.start(true, none);
  expect([next.checkout, next.lmSource]).toEqual([root, "adopted"]);
  next.useBuiltin();
  const later = new Settings(file, release, {});
  await later.start(true, async () => root);
  expect(later.lmSource).toBe("builtin");
  // A checkout that is gone isn't kept.
  const gone = join(temp(), "s.json");
  writeFileSync(gone, JSON.stringify({ version: 1, buildRoot: "/gone" }));
  const g = new Settings(gone, release, {});
  await g.start(true, none);
  expect(g.lmSource).toBe("builtin");
});

test("the earlier checkout is the one this app's own hosts run from, else the one `lm` links to", () => {
  const bun = "/Users/me/.bun/bin/bun --no-env-file ";
  const commands = [
    bun + "/Users/me/other/packages/cli/src/main.ts serve --agents --port 20001",
    bun + "/Users/me/other/packages/cli/src/main.ts serve --agents --port 20002",
    bun + "/Users/me/my lm/packages/cli/src/main.ts serve --agents --local-only --port 30001",
    "/bin/zsh -c echo /x/packages/cli/src/main.ts",
  ];
  const all = () => true;
  expect(earlierCheckout(commands, new Set([30001]), [], all)).toBe("/Users/me/my lm");
  expect(earlierCheckout(commands, new Set([1]), ["/Users/me/LM/loxomi", "/opt/x/bin/lm"], all)).toBe("/Users/me/LM");
  expect(earlierCheckout(commands, new Set([30001]), ["/Users/me/LM/loxomi"], d => d === "/Users/me/LM")).toBe("/Users/me/LM");
  expect(earlierCheckout(commands, new Set(), [], all)).toBeUndefined();
});

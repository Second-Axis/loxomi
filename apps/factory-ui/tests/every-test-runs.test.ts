// Every test file of the page is in `npm test` (task 1193). A file with a command of its own, or with none, is one that
// nobody runs before a push: 14 were left out, and three of them broke on dev without anyone noticing.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

// The only files that `npm test` may leave out, each with the task that repairs it.
const KNOWN_FAILURES: string[] = [];

const isTest = /\.(?:test|spec)\.[cm]?[jt]sx?$/;

/** What is wrong, in words that name the file. */
export function problems(files: string[], script: string, known: string[]) {
  const run = script.split(/\s+/);
  return [
    ...files.filter(f => !run.includes(f) && !known.includes(f)).map(f => f + " is not in `npm test`. Add it to the \"test\" script in package.json."),
    ...known.filter(f => !files.includes(f)).map(f => f + " is a known failure but doesn't exist. Take it off KNOWN_FAILURES."),
    ...known.filter(f => run.includes(f)).map(f => f + " is in `npm test`, so take it off KNOWN_FAILURES."),
  ];
}

{
  // Proof on synthetic lists.
  const script = "bun scripts/test.ts tests/a.test.ts tests/b.test.tsx";
  assert.deepEqual(problems(["tests/a.test.ts", "tests/b.test.tsx"], script, []), []);
  assert.match(problems(["tests/a.test.ts", "tests/new.test.ts"], script, [])[0], /^tests\/new\.test\.ts is not in `npm test`/);
  assert.match(problems(["tests/a.test.tsx"], script, [])[0], /^tests\/a\.test\.tsx is not in/, "a name that only starts the same is another file");
  assert.deepEqual(problems(["tests/a.test.ts", "tests/c.test.ts"], script, ["tests/c.test.ts"]), []);
  assert.match(problems([], script, ["tests/gone.test.ts"])[0], /doesn't exist/);
  assert.match(problems(["tests/a.test.ts"], script, ["tests/a.test.ts"])[0], /take it off/);
  console.log("PASS the check names a test file that is in no command, and a known failure that is out of date");
}

{
  const root = join(import.meta.dir, "..");
  const files = ["app", "components", "lib", "scripts", "tests"].flatMap(dir => readdirSync(join(root, dir), { recursive: true, withFileTypes: true })
    .filter(e => e.isFile() && isTest.test(e.name)).map(e => relative(root, join(e.parentPath, e.name)).split(sep).join("/"))).sort();
  const script = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).scripts.test as string;
  const found = problems(files, script, KNOWN_FAILURES);
  for (const problem of found) console.log("FAIL " + problem);
  if (found.length) process.exit(1);
  console.log(`PASS npm test runs ${files.length - KNOWN_FAILURES.length} of the page's ${files.length} test files; known failures: ${KNOWN_FAILURES.join(", ") || "none"}`);
}

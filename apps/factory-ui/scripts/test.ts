// `npm test`: runs each file that package.json's "test" script names as a `bun` process of its own, four at a time.
// Every file runs, also after one failed, and the last lines name the files that failed.
//   npm test -- --jobs=1          one at a time
//   bun scripts/test.ts <file>…   only these files
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const args = process.argv.slice(2);
const files = args.filter(a => !a.startsWith("--"));
const jobs = Number(args.findLast(a => a.startsWith("--jobs="))?.slice("--jobs=".length) ?? 4);
if (!files.length || !Number.isInteger(jobs) || jobs < 1) {
  console.error("Usage: bun scripts/test.ts [--jobs=4] <test file>…");
  process.exit(2);
}
const seconds = (since: number) => ((performance.now() - since) / 1000).toFixed(1) + " s";

/** One file, with its output kept together: files that run at the same time never mix their lines. */
async function run(file: string) {
  const since = performance.now();
  const child = Bun.spawn([process.execPath, file], { cwd: root, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const output: Uint8Array[] = [];
  const read = async (stream: ReadableStream<Uint8Array>) => { for await (const chunk of stream) output.push(chunk); };
  const drained = Promise.all([read(child.stdout), read(child.stderr)]);
  const code = await child.exited;
  // A program that the test left running can keep the pipe open, so the rest of the output gets a second, not forever.
  await Promise.race([drained, Bun.sleep(1000)]);
  process.stdout.write(`\n--- ${file} · ${code ? "FAILED, exit " + code : "passed"} · ${seconds(since)}\n` + Buffer.concat(output));
  return code === 0;
}

const start = performance.now();
const failed: string[] = [];
const next = files.values();
await Promise.all(Array.from({ length: jobs }, async () => {
  for (const file of next) if (!await run(file)) failed.push(file);
}));
if (failed.length) console.log(`\n${failed.length} of ${files.length} test files FAILED in ${seconds(start)}:\n` + failed.sort().map(f => "  " + f).join("\n"));
else console.log(`\nAll ${files.length} test files passed in ${seconds(start)}`);
process.exit(failed.length ? 1 : 0);

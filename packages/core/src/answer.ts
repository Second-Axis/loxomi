/** What a program says about something, for programs that only look something up and always print an answer when they end
 *  with 0. Never for one that changes something: it may run more than once.
 *  On a busy Mac, spawnSync of Bun before 1.4.0 now and then gives back exit code 0 and none of the output, and so does
 *  node:child_process in Bun (oven-sh/bun#46142, task 1379). The answer is there when LM asks again.
 *  code is null if the program was stopped, as after the timeout.
 *  Where the caller can wait, use Bun.spawn: it loses nothing, and a host can't get stuck in it (oven-sh/bun#34069). */
export function answerOf(argv: string[], options: { cwd?: string; env?: Record<string, string | undefined>; stdin?: Uint8Array; timeout?: number } = {}) {
  const ask = () => Bun.spawnSync(argv, { stdin: "ignore", ...options, stdout: "pipe", stderr: "pipe" });
  let got = ask();
  for (let again = 0; again < 5 && got.exitCode === 0 && !got.stdout.length; again++) got = ask();
  return { code: got.exitCode as number | null, out: got.stdout.toString(), err: got.stderr.toString() };
}

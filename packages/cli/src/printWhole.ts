import { writeSync } from "node:fs";
import { format } from "node:util";

/** Everything console.log and console.error print arrives, however slowly a pipe is read.
 *  Bun makes a pipe non-blocking once anything looks at process.stdout, and ui.ts does while it loads. From then on
 *  console.log silently drops what the pipe has no room for: all after the first 64 KB. process.exit drops what
 *  process.stdout.write still holds. So each line is written here before the command goes on, waiting for room.
 *  Only for commands that print and end: a host must not stand still because nobody reads its output. */
export function printWhole() {
  if (!process.stdout.isTTY) console.log = printer(1);
  if (!process.stderr.isTTY) console.error = printer(2);
}

function printer(fd: number) {
  let open = true;
  return (...args: unknown[]) => {
    const bytes = Buffer.from(format(...args) + "\n");
    for (let at = 0; open && at < bytes.length;) {
      try { at += writeSync(fd, bytes, at); }
      catch (error) {
        const { code } = error as NodeJS.ErrnoException;
        if (code === "EAGAIN") Bun.sleepSync(2);
        // The reader is gone (`lm … | head`). The command still finishes its work, with its own exit code.
        else if (code !== "EINTR") open = false;
      }
    }
  };
}

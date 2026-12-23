// An exclusive lock shared by every process on this machine: flock(2) on a lock
// file, through bun:ffi. The kernel releases it when the holder closes the file
// or dies, so a crashed holder never leaves a lock behind and no process ever
// has to guess whether a lock is stale. Within one process, callers queue on a
// promise chain first, so the process never polls against itself.
import { dlopen, FFIType } from "bun:ffi";
import { closeSync, openSync } from "node:fs";

const LOCK_EX = 2, LOCK_NB = 4, LOCK_UN = 8;
let native: ((fd: number, op: number) => number) | null | undefined;
function flock(): ((fd: number, op: number) => number) | null {
  if (native !== undefined) return native;
  try {
    const lib = dlopen(process.platform === "darwin" ? "/usr/lib/libSystem.B.dylib" : "libc.so.6", {
      flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    });
    native = (fd, op) => lib.symbols.flock(fd, op) as number;
  } catch {
    native = null;
  }
  return native;
}

export class LockUnavailable extends Error {}

const queues = new Map<string, Promise<unknown>>();

/**
 * Runs `fn` while holding the exclusive lock on `path` (created 0600 if missing).
 * Waits up to `timeoutMs`; throws LockUnavailable when the lock cannot be taken
 * in time, or when this platform has no flock. Never runs `fn` without the lock.
 */
export async function withLock<T>(path: string, fn: () => Promise<T>, o: { timeoutMs?: number; pollMs?: number } = {}): Promise<T> {
  const lock = flock();
  if (!lock) throw new LockUnavailable("flock is not available");
  const prior = queues.get(path) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((resolve) => { release = resolve; });
  const tail = prior.then(() => mine);
  queues.set(path, tail);
  try {
    await prior.catch(() => {});
    const fd = openSync(path, "a+", 0o600);
    try {
      const deadline = Date.now() + (o.timeoutMs ?? 60_000);
      for (;;) {
        if (lock(fd, LOCK_EX | LOCK_NB) === 0) break;
        if (Date.now() >= deadline) throw new LockUnavailable("timed out waiting for " + path);
        await Bun.sleep((o.pollMs ?? 20) + Math.random() * 10);
      }
      try {
        return await fn();
      } finally {
        lock(fd, LOCK_UN);
      }
    } finally {
      closeSync(fd);
    }
  } finally {
    release();
    if (queues.get(path) === tail) queues.delete(path);
  }
}

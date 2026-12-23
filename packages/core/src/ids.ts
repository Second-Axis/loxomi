// Monotonic ULID-style ids: 48-bit timestamp + 80-bit randomness, Crockford
// base32. Monotonic within a process so ledger ids sort by insertion order
// even inside one millisecond. Clock and RNG are injectable so tests are
// fully deterministic (docs/TESTING.md layer 1).

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export interface IdGen {
  next(): string;
}

export function makeIdGen(opts?: { now?: () => number; random?: () => number }): IdGen {
  const now = opts?.now ?? Date.now;
  const random = opts?.random ?? Math.random;
  let lastTime = -1;
  let lastRand: number[] = [];

  return {
    next(): string {
      let t = now();
      if (t < lastTime) t = lastTime; // never go backwards
      if (t === lastTime) {
        // increment the random part for monotonicity
        for (let i = lastRand.length - 1; i >= 0; i--) {
          const cur = lastRand[i]!;
          if (cur < 31) {
            lastRand[i] = cur + 1;
            break;
          }
          lastRand[i] = 0;
        }
      } else {
        lastTime = t;
        lastRand = Array.from({ length: 16 }, () => Math.floor(random() * 32));
      }
      let time = "";
      let rem = t;
      for (let i = 0; i < 10; i++) {
        time = ALPHABET[rem % 32] + time;
        rem = Math.floor(rem / 32);
      }
      return time + lastRand.map((n) => ALPHABET[n]).join("");
    },
  };
}

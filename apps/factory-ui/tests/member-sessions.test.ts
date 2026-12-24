// A teammate's local browser sign-in across a web server restart (task 317): one private file per session that only
// the browser's own cookie opens, and that ends with sign-out or its time limit.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_SESSION_MS, Sessions } from "../lib/session";

const root = mkdtempSync(join(tmpdir(), "lm-web-sessions-")), dir = join(root, "web-sessions");
const data = { project: "p1", base: "http://127.0.0.1:4100", token: "sah_" + "t".repeat(32), principal: "user:kabir", factories: ["f1"] };
let now = 1_800_000_000_000;
const start = () => new Sessions(() => now, dir);
const files = () => readdirSync(dir);
try {
  const kept = start().create(data);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(files().length, 1);
  const path = join(dir, files()[0]!), text = readFileSync(path, "utf8");
  assert.equal(statSync(path).mode & 0o777, 0o600);
  for (const secret of [data.token, kept.id, kept.key, "kabir"]) assert.ok(!text.includes(secret) && !path.includes(secret), "nothing readable without the cookie");
  // A restart keeps the sign-in, exactly as it was. The page's half goes to the browser only.
  const { key, ...session } = kept;
  assert.deepEqual(start().get(kept.id), session);
  assert.ok(!JSON.stringify(session).includes(key));
  // It opens with both halves of the same sign-in, and with nothing else (task 551).
  const riya = start().create({ ...data, principal: "user:riya" });
  assert.deepEqual(start().open(kept.id, key), session);
  for (const page of [null, "", "A".repeat(43), session.page, kept.id, riya.key]) assert.equal(start().open(kept.id, page), undefined);
  start().delete(riya.id);
  // Another cookie, or one that isn't a session ID, opens nothing.
  for (const id of ["A".repeat(43), kept.id.slice(1) + "A", "../" + files()[0], ""]) assert.equal(start().get(id), undefined);
  // A file copied under another session's name doesn't open there.
  const other = start().create({ ...data, principal: "user:riya" });
  const otherFile = files().map(f => join(dir, f)).find(f => f !== path)!;
  writeFileSync(otherFile, text);
  assert.equal(start().get(other.id), undefined);
  rmSync(otherFile);
  // Sign-out ends it for the next process too.
  start().delete(kept.id);
  assert.equal(start().get(kept.id), undefined);
  assert.deepEqual(files(), []);
  // The 12-hour limit holds across restarts, and files that ran out are swept at the next sign-in.
  const late = start().create({ ...data, expiresAt: now + 999 * 3600_000 });
  assert.equal(late.expiresAt, now + MAX_SESSION_MS);
  now += MAX_SESSION_MS;
  assert.equal(start().get(late.id), undefined);
  assert.deepEqual(files(), []);
  start().create(data);
  now += MAX_SESSION_MS + 1;
  const fresh = start().create(data);
  assert.equal(files().length, 1);
  assert.ok(start().get(fresh.id));
  // Without a folder, and with one that can't be written, a session lives in this process only.
  const memory = new Sessions(() => now), m = memory.create(data);
  assert.ok(memory.get(m.id));
  writeFileSync(join(root, "file"), "");
  const blocked = new Sessions(() => now, join(root, "file", "x")), b = blocked.create(data);
  assert.ok(blocked.get(b.id));
  console.log("member sessions: ok");
} finally { rmSync(root, { recursive: true, force: true }); }

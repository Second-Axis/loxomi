// Who may use this page as the owner (task 504). Any program on this computer can reach a loopback port and
// write its own Host and Origin headers, an agent's shell included, so the owner is only a browser that holds a key.
// A key is random, new for each browser, and has two halves. Both are needed:
//   cookie  an HttpOnly cookie. Browsers send it to every port of 127.0.0.1, so any page the owner opens there, such as
//           a dev server an agent started, receives it too.
//   page    kept in this page's own storage, which no other port can read, and sent as a header.
// The disk keeps only their hashes, under ~/.loxomi, which an agent's sandbox can neither read nor write.
//
// `lm web open` hands a browser its first key: it writes the hash of a one-time code here and opens the page with the
// code after the #, which no server sees. The page trades the code for a key. LM.app writes its own key.
// Shared by the page's server, the lm command (packages/cli/src/webService.ts) and LM.app (apps/desktop/src/main.ts).
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const CODE_MS = 2 * 60_000;
/** Browsers keep a cookie at most 400 days. Each visit starts that again. */
export const KEY_SECONDS = 400 * 86_400;
export const OPEN_HINT = "To use LM in this browser, run lm web open in a terminal on this Mac.";
/** Cookies are shared by every port of 127.0.0.1, so the name says which page the key is for. */
export const ownerCookie = (port: number) => "lxf_owner_" + port;
export const openUrl = (port: number, code: string) => "http://127.0.0.1:" + port + "/#open=" + code;

export const KEY_HEADER = "x-factory-key";
export type OwnerKey = { cookie: string; page: string };

const SECRET = /^[A-Za-z0-9_-]{43}$/;
const FILE = /^(?:key|code)-[0-9a-f]{64}\.json$/;
type Kind = "key" | "code";
type Row = { version: 1; port: number; at: number; page?: string; expiresAt?: number };
const secret = () => randomBytes(32).toString("base64url");
const hash = (label: string, value: string) => createHash("sha256").update("lxf owner " + label + "\n" + value).digest("hex");

export class OwnerKeys {
  constructor(readonly dir: string, private now = () => Date.now()) {}
  private path(kind: Kind, value: string) { return join(this.dir, kind + "-" + hash(kind, value) + ".json"); }
  private read(path: string): Row | undefined {
    try {
      const info = lstatSync(path);
      if (!info.isFile() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) return;
      const row = JSON.parse(readFileSync(path, "utf8")) as Row;
      return row.version === 1 && Number.isInteger(row.port) ? row : undefined;
    } catch { return; }
  }
  private write(kind: Kind, port: number, more: Pick<Row, "page" | "expiresAt">) {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    chmodSync(this.dir, 0o700);
    const value = secret(), path = this.path(kind, value), row: Row = { version: 1, port, at: this.now(), ...more };
    const tmp = path + "." + randomBytes(4).toString("hex") + ".tmp";
    writeFileSync(tmp, JSON.stringify(row), { mode: 0o600, flag: "wx" });
    renameSync(tmp, path);
    return value;
  }
  private files() {
    try { return readdirSync(this.dir).filter(name => FILE.test(name)).map(name => join(this.dir, name)); } catch { return []; }
  }

  /** A new key for one browser, on the page served at this port. */
  issue(port: number): OwnerKey {
    const page = secret();
    return { cookie: this.write("key", port, { page: hash("page", page) }), page };
  }
  valid(key: Partial<OwnerKey>, port: number) {
    if (!key.cookie || !key.page || !SECRET.test(key.cookie) || !SECRET.test(key.page)) return false;
    const row = this.read(this.path("key", key.cookie));
    return row?.port === port && row.page === hash("page", key.page);
  }
  revoke({ cookie }: Partial<OwnerKey>) { if (cookie && SECRET.test(cookie)) rmSync(this.path("key", cookie), { force: true }); }
  /** Signs every browser out. Codes not used yet stop working too. */
  revokeAll() {
    const all = this.files();
    for (const path of all) rmSync(path, { force: true });
    return all.filter(path => path.startsWith(join(this.dir, "key-"))).length;
  }

  /** A code that opens the page once, soon. */
  code(port: number) {
    for (const path of this.files()) if ((this.read(path)?.expiresAt ?? Infinity) <= this.now()) rmSync(path, { force: true });
    return this.write("code", port, { expiresAt: this.now() + CODE_MS });
  }
  /** Trades a code for a key. Only one caller can remove the file, so a code works once. */
  redeem(code: string, port: number): OwnerKey | undefined {
    if (!SECRET.test(code)) return;
    const path = this.path("code", code), row = this.read(path);
    if (!row) return;
    try { unlinkSync(path); } catch { return; }
    return row.port === port && (row.expiresAt ?? 0) > this.now() ? this.issue(port) : undefined;
  }

  /** The ports of every page a key or code was made for. LM's sandbox closes them to agents' shells. */
  ports() { return [...new Set(this.files().flatMap(path => this.read(path)?.port ?? []))]; }
}

export const ownerKeys = () => new OwnerKeys(join(homedir(), ".loxomi", "web-keys"));

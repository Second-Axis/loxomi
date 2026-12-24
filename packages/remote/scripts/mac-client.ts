#!/usr/bin/env bun
// Adds LM.app's Google client to this deployment's own settings, packages/remote/remote.local.json (git-ignored).
//   bun packages/remote/scripts/mac-client.ts <client JSON file from Google> [--page https://lm.example.com]
// The file is the one Google offers when you create a client of type "Desktop app". --page is the hosted page's
// address, which LM.app needs to find this Factory. Every other setting stays as it is, and the settings file
// becomes private to you (0600). Neither value is ever printed. Afterwards the downloaded file can go.
import { randomBytes } from "node:crypto";
import { closeSync, constants, fsyncSync, lstatSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import { nativeClientFile, parsePublicValues, publicOrigin } from "../src/connectorConfig";

export function addMacClient(settings: string, download: string, page?: string): void {
  const st = lstatSync(settings, { throwIfNoEntry: false });
  if (!st) throw new Error("There are no settings yet at " + settings + " (docs/REMOTE-HOSTING.md, Your values)");
  if (!st.isFile() || st.uid !== process.getuid?.()) throw new Error(settings + " must be a regular file owned by you");
  let current: Record<string, unknown>;
  try { current = JSON.parse(readFileSync(settings, "utf8")); } catch { throw new Error(settings + " is not valid JSON"); }
  let text: string;
  try { text = readFileSync(download, "utf8"); } catch { throw new Error("Can't read " + download); }
  const { nativeClientId: _, nativeClientSecret: __, ...rest } = current;
  const next = { ...rest, ...(page ? { pageUrl: publicOrigin(page) } : {}), ...nativeClientFile(text) };
  parsePublicValues(next); // The rules every reader of this file applies. Throws before anything is written.
  const tmp = settings + "." + randomBytes(6).toString("hex") + ".tmp";
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { writeSync(fd, JSON.stringify(next, null, 2) + "\n"); fsyncSync(fd); } catch (e) { unlinkSync(tmp); throw e; } finally { closeSync(fd); }
  renameSync(tmp, settings);
}

if (import.meta.main) {
  const args = process.argv.slice(2), at = args.indexOf("--page");
  const page = at < 0 ? undefined : args.splice(at, 2)[1];
  const settings = join(import.meta.dir, "..", "remote.local.json");
  if (args.length !== 1 || (at >= 0 && !page)) {
    console.error("Usage: bun packages/remote/scripts/mac-client.ts <client JSON file from Google> [--page https://lm.example.com]");
    process.exit(1);
  }
  try { addMacClient(settings, args[0]!, page); }
  catch (e) { console.error("mac-client: " + (e as Error).message.replace(/^(?:connector|remote\.public)\.json: /, "")); process.exit(1); }
  console.log("Added the Mac app's Google client to " + settings + ". You can delete the downloaded file now.");
}

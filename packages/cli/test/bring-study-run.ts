// The study of "Bring your agents" (task 981) with the installed Claude Code or Codex and its real model, on invented sessions.
//
//   bun packages/cli/test/bring-study-run.ts claude|codex [--model=<model>] [--empty] [--out=<folder>]
//
// The sessions, the checkout and the files are made up in a temporary folder. Only the sign-in is the one on this Mac, as the
// study uses it on a teammate's: the program is started as usual and nothing of it is changed. It costs one normal answer.
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { askEngine, binaryOf } from "../src/bring/engine";
import { existingAgents } from "../src/bring/existing";
import { drafts, outgoing, prepare, studyPrompt, STUDY_SCHEMA, type Engine } from "../src/bring/study";
import { digestSessions } from "../src/pastSessions";
import { readContribution } from "@secondaxis/core";
import { inventOwnAgents, inventPerson, ONE_OFF, PLANTED, SESSIONS } from "./fixtures/inventedSessions";

const engine = process.argv[2] as Engine, arg = (n: string) => process.argv.find((a) => a.startsWith("--" + n + "="))?.split("=")[1], empty = process.argv.includes("--empty");
const root = realpathSync(mkdtempSync(join(tmpdir(), "lm-bring-run-")));
try {
  const p = inventPerson(root, empty ? ONE_OFF : SESSIONS), folder = join(root, "study");
  if (!empty) inventOwnAgents(p);
  mkdirSync(folder);
  // What the program prints is kept beside, for the tokens it says it used.
  const binary = join(root, "program"), printed = join(root, "printed");
  writeFileSync(binary, `#!/bin/sh\n'${binaryOf(engine)}' "$@" | tee -a '${printed}'\n`); chmodSync(binary, 0o755);
  const past = await digestSessions(p.checkout, join(folder, "sessions"), p.homes), existing = existingAgents(p.checkout, p.homes);
  const m = prepare(folder, existing, [p.checkout], p.home, past.sessions), t = Date.now(), read = new Set<string>();
  const answer = await askEngine(engine, { folder, binary, schema: STUDY_SCHEMA, ...(arg("model") ? { model: arg("model")! } : {}), onFile: (f) => read.add(f.split("/").at(-1)!),
    prompt: studyPrompt({ sessions: past.sessions, agents: existing.filter((e) => e.kind !== "skill").length, skills: existing.filter((e) => e.kind === "skill").length }) });
  const result = drafts(answer, m), text = JSON.stringify(result);
  console.log(`${engine}: ${Math.round((Date.now() - t) / 1000)} s, ${past.sessions} sessions, ${read.size} files opened`);
  const events = readFileSync(printed, "utf8").split("\n").flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } }), end = events.filter((e: { type?: string } | null) => e?.type === "result" || e?.type === "turn.completed").at(-1);
  console.log("tokens: " + JSON.stringify(end?.usage ?? null) + "  models: " + JSON.stringify(end?.modelUsage ?? null) + "  turns: " + (end?.num_turns ?? "?"));
  console.log("reason: " + result.reason);
  for (const d of result.drafts) console.log(`\n[${d.from}${d.selected ? ", selected" : ""}] ${d.name} (${d.id})\n  does: ${d.does}\n  jobs: ${d.jobs}\n  based on: ${d.basedOn}\n  skills: ${d.skills.map((s) => s.id + " +" + s.files.length).join(", ")}  schedule: ${JSON.stringify(d.schedule)}\n  notes: ${d.notes.join(" | ")}\n  instructions (${d.instructions.length}):\n${d.instructions.replace(/^/gm, "    ")}`);
  if (result.drafts.length) readContribution({ version: 1, agents: result.drafts.map(outgoing) });
  const leaked = Object.entries({ ...PLANTED, customerWords: "pallet discount applied before anybody", northwind: "Northwind", home: p.home }).filter(([, v]) => text.includes(v)).map(([k]) => k);
  console.log("\n" + (leaked.length ? "FAIL planted text came through: " + leaked.join(", ") : "PASS no planted credential, address, folder or customer in the result"));
  if (arg("out")) { mkdirSync(arg("out")!, { recursive: true }); writeFileSync(join(arg("out")!, `study-${engine}${empty ? "-empty" : ""}.json`), JSON.stringify({ answer, result, sent: result.drafts.map(outgoing), read: [...read], end }, null, 1)); }
} finally { rmSync(root, { recursive: true, force: true }); }

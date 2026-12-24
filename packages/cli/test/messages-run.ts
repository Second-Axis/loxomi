// Task 729: a message to a busy agent that was not read when the host went away is delivered once by the next host, in
// order, with its images. Real LM hosts in a throwaway HOME (realHosts.ts), with a stub `claude` that reads what waits
// only between two steps, as Claude Code does, and writes down everything it reads.
//
//   bun packages/cli/test/messages-run.ts [--stop=SIGTERM|SIGKILL|crash|agents] [--late] [--from=<checkout>] [--to=<checkout>]
//
// --stop is explained in restart-run.ts. With --late the next host starts only after the CLIs that a killed host left
// behind have read what they were given. Those messages may not be delivered again.
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { workspaceId } from "../src/agentStore";
import { TeamStore } from "../src/teamCredentials";
import { FakeClaudeOAuth, fileKeys } from "./fakeClaudeOAuth";
import { alive, checks, HERE, option, realHosts, rows, until } from "./realHosts";

const late = process.argv.includes("--late"), how = option("stop") ?? (late ? "SIGKILL" : "SIGTERM"), from = resolve(option("from") ?? HERE), to = resolve(option("to") ?? HERE);
const claude = (notes: string) => `const path = require("path"), dir = ${JSON.stringify(notes)};
const arg = (name) => { const i = process.argv.indexOf(name); return i < 0 ? undefined : process.argv[i + 1]; };
const resume = arg("--resume"), session = resume ?? crypto.randomUUID();
const logs = path.join(process.env.CLAUDE_CONFIG_DIR || process.env.HOME + "/.claude", "projects", "p");
fs.mkdirSync(logs, { recursive: true });
const keep = (x) => fs.appendFileSync(logs + "/" + session + ".jsonl", JSON.stringify(x) + "\\n");
const send = (x) => { try { fs.writeSync(1, JSON.stringify({ session_id: session, ...x }) + "\\n"); } catch {} };
const read = (m, how) => {
  const c = m.message.content, text = typeof c === "string" ? c : c.map((b) => b.text ?? "").join("\\n");
  fs.appendFileSync(dir + "/read.log", JSON.stringify({ pid: process.pid, how, text, images: typeof c === "string" ? 0 : c.filter((b) => b.type === "image").length, resume: resume ?? null }) + "\\n");
  return text;
};
const waiting = [];
let first;
const begun = new Promise((go) => { first = go; });
(async () => {
  for await (const line of console) {
    const m = JSON.parse(line);
    if (m.type !== "user") continue;
    if (first) { first(m); first = undefined; continue; }
    waiting.push(m);
    keep({ type: "queue-operation", operation: "enqueue", content: m.message.content });
    send({ type: "command_lifecycle", command_uuid: m.uuid, state: "queued" });
  }
  if (first) process.exit(0); // A host that only wanted the list of models.
})();
const step = async (ms) => {
  await Bun.sleep(ms);
  for (const m of waiting.splice(0)) {
    read(m, "joined");
    keep({ type: "attachment", attachment: { type: "queued_command", prompt: m.message.content, source_uuid: m.uuid } });
    send({ type: "command_lifecycle", command_uuid: m.uuid, state: "started" });
  }
};
const m = await begun;
send({ type: "command_lifecycle", command_uuid: m.uuid, state: "started" });
send({ type: "system", subtype: "init", model: "stub" });
const text = read(m, "prompt");
keep({ type: "user", uuid: m.uuid, message: m.message });
const goesOn = text.includes("cut off your last turn");
// Busy until the test lets it read again, which is only after its host is gone.
if (!goesOn && text.includes("BUSY")) while (!fs.existsSync(dir + "/read-on")) await Bun.sleep(25);
await step(goesOn ? 400 : 100); await step(300);
send({ type: "assistant", message: { content: [{ type: "text", text: "Done." }], usage: { input_tokens: 10, output_tokens: 5 } } });
send({ type: "result", subtype: "success", is_error: false, num_turns: 1, result: "Done.", origin: { kind: "unclassified" } });
process.exit(0);
`;
const oauth = new FakeClaudeOAuth({ lifetimeMs: 3600_000 });
const h = await realHosts(how, ["project"], claude);
const { check, finish } = checks();
type Read = { pid: number; how: "prompt" | "joined"; text: string; images: number; resume: string | null };
const reads = () => h.lines("read.log").map((l) => JSON.parse(l) as Read);
// A new conversation starts with a handoff, which quotes earlier messages as history. What follows it is new.
const markers = (list: Read[]) => list.flatMap((r) => r.text.split("Do not redo completed side effects.").at(-1)!.match(/MSG-\w+/g) ?? []);
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const image = (text: string) => ({ text, images: [{ mediaType: "image/png", data: PNG }] });
const events = () => rows<{ kind: string; author: string; payload: string; request_key: string | null; images: string | null }>(h.ledgerDb,
  "SELECT kind,author,payload,request_key,images FROM events WHERE kind IN ('message.user','message.dropped') ORDER BY rowid");
try {
  // kabir is in the team and has signed in with an account of their own, against a fake sign-in server.
  const agents = join(h.root, "agents", workspaceId(h.cwd)), kabir = { kind: "user", id: "kabir" } as const, owner = { kind: "user", id: "aakash", name: "aakash" } as const;
  const factory = (await Bun.file(join(agents, "factory", "factory.json")).json()).id as string;
  const team = new TeamStore(join(agents, "team"), factory, owner, { keys: fileKeys(h.keyDir), memberClaude: { oauth: oauth.client() } });
  const { enrollmentToken } = team.setMember(owner, factory, "kabir", "user");
  team.setCapacity(owner, factory, "team");
  const signin = await team.startUsageSignin(kabir, factory, true, { label: "Kabir's Claude", accept: true });
  await team.usageSigninCode(kabir, factory, true, signin.id, { code: oauth.approve(signin.url!, "kabir@example.test").pasted });
  team.close();

  await h.start(from);
  const token = (await h.http("POST", "/auth", { identityToken: enrollmentToken }, h.cwd, "")).json.token as string;
  if (!token) throw new Error("kabir has no token");
  const say = (agent: string, body: string | Record<string, unknown>, key: string, who?: string) => h.say(agent, body, key, h.cwd, who);

  // Every agent is busy with something that it is not done with when the host goes.
  const work = "BUSY";
  for (const agent of ["pr-review", "frontend-lead", "backend-lead", "orchestrator"]) await say(agent, work, "work-" + agent);
  await say("ci-management", work, "work-kabir", token);
  await until("five busy agents", () => reads().length === 5);
  const first = reads().map((r) => r.pid);

  await say("pr-review", "MSG-one", "one");
  for (const n of ["a", "b", "c"]) await say("frontend-lead", "MSG-three_" + n, "three_" + n);
  await say("backend-lead", "MSG-image_a", "image_a");
  await say("backend-lead", image("MSG-image_gone"), "image_gone");
  await say("backend-lead", image("MSG-image_b"), "image_b");
  await say("backend-lead", "MSG-image_c", "image_c");
  const withdrawn = await h.http("DELETE", "/session/" + h.local().sessions["backend-lead"] + "/queue/image_gone");
  await say("ci-management", "MSG-kabir", "kabir", token);
  await say("ci-management", "MSG-owner", "owner");
  // As `lm attach` does with /steer: without a key.
  const steered = await h.http("POST", "/session/" + h.local().sessions["orchestrator"] + "/steer", { text: "MSG-steer" });
  check("the host took every message, and the withdrawal", withdrawn.status < 300 && steered.status === 202, [withdrawn, steered]);
  await Bun.sleep(300);
  check("nobody had read any of them when the host went", !markers(reads()).length, markers(reads()));

  await h.stop(from, first);
  if (late) {
    writeFileSync(join(h.stub, "read-on"), "");
    await until("the CLIs left behind to read what they were given and to end", () => !first.some(alive));
  }
  const before = markers(reads());
  console.log("     " + how + "; read by CLIs that outlived the host: " + (before.join(", ") || "nothing"));
  await h.start(to);
  const EXPECTED = { "pr-review": ["one"], "frontend-lead": ["three_a", "three_b", "three_c"],
    "backend-lead": ["image_a", "image_b", "image_c"], "ci-management": ["kabir", "owner"], "orchestrator": ["steer"] };
  const all = Object.values(EXPECTED).flat();
  await until("", () => all.every((n) => markers(reads()).includes("MSG-" + n)) &&
    !rows(h.agentsDb, "SELECT 1 FROM jobs WHERE status IN ('queued','cut','running','steering')").length, 40_000);
  // A client that lost the answer sends the same message again.
  const again = await h.say("pr-review", "MSG-one", "one");
  await Bun.sleep(1000);

  const seen = markers(reads()), log = events();
  for (const r of reads()) if (markers([r]).length) console.log("     " + (first.includes(r.pid) ? "outlived the host" : r.resume ? "next host, resumed" : "next host, new") + ", " + r.how + ": " + markers([r]).join(", ") + (r.images ? " with " + r.images + " image" : ""));
  for (const [agent, names] of Object.entries(EXPECTED)) {
    const mine = seen.filter((m) => names.includes(m.slice(4)));
    check(agent + ": " + (names.length === 1 ? "its message was" : "its " + names.length + " messages were") + " read once each, in order", mine.join() === names.map((n) => "MSG-" + n).join(), mine);
  }
  // A host gives its CLI one message at a time, so a CLI that lives on has the first one of each agent.
  check("a CLI that outlived the host read only what it had been given", before.sort().join() === (late ? "MSG-image_a,MSG-one,MSG-steer,MSG-three_a" : ""), before);
  check("the withdrawn message was never sent", !seen.includes("MSG-image_gone"));
  check("the image came with its message, and only with that one", reads().filter((r) => r.images).map((r) => [markers([r]).join(), r.images]).join(";") === "MSG-image_b,1", reads().filter((r) => r.images));
  const inChat = log.filter((e) => e.kind === "message.user" && e.payload.includes("MSG-"));
  check("each is in the chat once, as its sender's message", inChat.length === all.length &&
    all.every((n) => inChat.filter((e) => e.payload.includes("MSG-" + n + "\"") && JSON.parse(e.author).id === (n === "kabir" ? "kabir" : JSON.parse(log.find((x) => x.request_key === "one")!.author).id)).length === 1), inChat);
  check("the chat shows the image with its message", JSON.parse(inChat.find((e) => e.payload.includes("image_b"))?.images ?? "[]").length === 1);
  const dropped = log.filter((e) => e.kind === "message.dropped").map((e) => e.request_key);
  check("nobody was told that a message was lost, except about the withdrawn one", dropped.join() === "image_gone", dropped);
  check("the same message sent again is not a second one", again.accepted && markers(reads()).filter((m) => m === "MSG-one").length === 1, again);
  const count = reads().length;
  await h.stop(to, []); await h.start(to); await Bun.sleep(2000);
  check("one more restart delivers nothing again", reads().length === count, reads().slice(count));
} finally {
  oauth.stop();
  check("no process of this run is left", await h.end());
}
finish();

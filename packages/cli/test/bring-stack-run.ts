// The two computers of fixtures/bringStack.ts, kept running to look at "Bring your agents" in a browser or in LM.app (task 981).
//   bun packages/cli/test/bring-stack-run.ts [--slow=MS] [--empty] [--signed-out]
// It prints one line of JSON: what the teammate's LM needs, and the owner's address. Then it takes commands on stdin, one a line:
// invite EMAIL · who EMAIL · offline · online · answer WORDS · state. For the teammate: lm COMMAND (that LM with the stand-ins for Claude's
// sign-in and the Keychain) · claude EMAIL URL (the person signs in on Claude's page) · logins. It ends with its stdin, and removes both homes.
// --signed-out: their Claude Code has no sign-in of its own.
import { GRETA, ownerSide, teammateSide } from "./fixtures/bringStack";

const option = (name: string) => process.argv.find((a) => a.startsWith("--" + name + "="))?.split("=")[1];
const owner = await ownerSide();
const mate = teammateSide({ slow: Number(option("slow") ?? 800), signedOut: process.argv.includes("--signed-out"), ...(process.argv.includes("--empty") ? { sessions: [], own: false } : {}) });
owner.google.state.who = GRETA;
const say = (v: object) => console.log(JSON.stringify(v));
say({ mate: { root: mate.root, home: mate.home, path: mate.path, commandFile: mate.commandFile, teams: mate.teams, checkout: mate.checkout }, google: owner.google.endpoints,
  invite: await owner.invite(GRETA), owner: { base: owner.host.url, token: owner.host.O, cwd: owner.host.cwd, home: owner.host.home } });
const end = () => { mate.clean(); owner.stop(); process.exit(0); };
process.on("SIGTERM", end); process.on("SIGINT", end);
for await (const line of console) {
  const [word, ...rest] = line.trim().split(" "), text = rest.join(" ");
  if (word === "invite") say({ invite: await owner.invite(text) });
  else if (word === "who") { owner.google.state.who = text; say({ who: text }); }
  else if (word === "offline") { owner.offline(); say({ offline: true }); }
  else if (word === "online") { await owner.online(); say({ online: true }); }
  else if (word === "answer") { await owner.host.idle(); say({ answered: (await owner.host.answer(text)).status }); }
  else if (word === "lm") say({ command: mate.standIn(text) });
  else if (word === "claude") say(mate.atClaude(rest[1]!, rest[0]!));
  else if (word === "logins") say({ logins: mate.logins() });
  else if (word === "state") say({ agents: owner.host.factory.directory().map((a) => a.id), card: owner.host.card() ?? null });
}
end();

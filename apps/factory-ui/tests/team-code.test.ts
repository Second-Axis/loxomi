// The owner's code for a new person, and how a checkout is known as the team's project (task 993).
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codeIn, decodeInvite, encodeInvite, pageOrigin } from "../lib/team/invite";
import { invited } from "../lib/team/invited";
import { normalizeRemote, remotesOf, sameProject } from "../lib/team/checkout";

const invite = { page: "https://factory.acme.com", workspace: "a".repeat(64), code: "sau_" + "0f".repeat(24), email: "kabir@acme.com" };
const code = encodeInvite(invite)!;
assert.match(code, /^lm1_[A-Za-z0-9_-]+$/);
assert.deepEqual(decodeInvite(code), invite);
// As people paste it: broken by a mail, with the message around it, with a word right behind it.
assert.deepEqual(decodeInvite("  " + code.slice(0, 40) + "\n" + code.slice(40, 90) + "\r\n " + code.slice(90) + "\n"), invite);
for (const tail of ["", " Thanks", ".", "\nSee you", "\n\nAakash"]) assert.deepEqual(decodeInvite("Hi Kabir, the code is " + code + tail), invite, tail);
assert.deepEqual(decodeInvite(encodeInvite({ ...invite, email: "Kabir@Acme.com" })!), invite);
for (const bad of ["", "lm1_", code.slice(0, 60), "sau_abc", "x".repeat(30_000), "lm1_" + btoa('["https://a.b","w","c"]')]) assert.equal(decodeInvite(bad), undefined, bad.slice(0, 40));
// Only an https origin, or a relay on this Mac.
for (const page of ["http://factory.acme.com", "https://factory.acme.com/x", "https://u:p@factory.acme.com", "javascript:alert(1)", ""]) {
  assert.equal(pageOrigin(page), undefined, page);
  assert.equal(encodeInvite({ ...invite, page }), undefined);
}
assert.equal(pageOrigin("http://127.0.0.1:8787"), "http://127.0.0.1:8787");
// A username without an email can't sign in with Google, so there is no such code for it.
assert.equal(encodeInvite({ ...invite, email: "kabir" }), undefined);
// The hosted page takes either text.
assert.equal(codeIn(code), invite.code);
assert.equal(codeIn(" sau_plain12 "), "sau_plain12");

// The owner's side: which code LM.app can use, read from what Remote access is set to on that Mac.
{
  const remote = mkdtempSync(join(tmpdir(), "lm-invited-")), file = join(remote, "connector.json");
  const base = { version: 1, enabled: true, relayUrl: "ws://127.0.0.1:8787/v1/connect", connectorId: "home", workspaces: [invite.workspace], googleClientId: "web.apps", nativeClientId: "7-desktop.apps.googleusercontent.com",
    workspaceDomain: "acme.com", local: { publicUrl: invite.page, host: "127.0.0.1", port: 8787 } };
  const now = (change: object, who = invite.email) => { writeFileSync(file, JSON.stringify({ ...base, ...change }), { mode: 0o600 }); return invited(invite.workspace, who, invite.code, remote); };
  try {
    assert.deepEqual(invited(invite.workspace, invite.email, invite.code, remote), { inviteProblem: "remote_off" }, "never turned on");
    assert.deepEqual(now({ enabled: false }), { inviteProblem: "remote_off" });
    assert.deepEqual(now({ workspaces: ["b".repeat(64)] }), { inviteProblem: "remote_off", elsewhere: true }, "on for another project");
    assert.deepEqual(now({ workspaces: ["b".repeat(64)], enabled: false }), { inviteProblem: "remote_off" });
    assert.deepEqual(now({}, "kabir"), { inviteProblem: "no_email" });
    assert.deepEqual(now({}), { invite: code });
    assert.deepEqual(now({ nativeClientId: undefined }), { inviteProblem: "not_set_up", page: invite.page }, "no Google sign-in for LM.app yet, but the page takes the code");
    const hosted = { relayUrl: "wss://relay.acme.com/v1/connect", local: undefined };
    assert.deepEqual(now(hosted), { inviteProblem: "not_set_up" }, "nothing says where the page is");
    assert.deepEqual(now({ ...hosted, pageUrl: invite.page }), { invite: code });
  } finally { rmSync(remote, { recursive: true, force: true }); }
}

const same = "github.com/acme/atlas";
for (const address of ["https://github.com/Acme/Atlas.git", "https://user:gh_token@github.com/acme/atlas", "git@github.com:acme/atlas.git", "ssh://git@github.com/acme/atlas.git",
  "ssh://git@github.com:22/acme/atlas", "git://github.com/acme/atlas.git", "https://github.com:443/acme/atlas/"]) assert.equal(normalizeRemote(address), same, address);
assert.equal(normalizeRemote("ssh://git@git.acme.com:2222/x/y.git"), "git.acme.com:2222/x/y");
assert.equal(normalizeRemote("git://127.0.0.1:49400/remote.git"), "127.0.0.1:49400/remote");
for (const address of ["/srv/git/atlas.git", "../atlas", "file:///srv/atlas.git", "", "https://", "github.com"]) assert.equal(normalizeRemote(address), undefined, address);

const dir = mkdtempSync(join(tmpdir(), "lm-checkout-"));
try {
  const main = join(dir, "atlas"), git = join(main, ".git"), tree = join(dir, "tree");
  mkdirSync(join(main, "packages/web"), { recursive: true });
  mkdirSync(join(git, "worktrees/tree"), { recursive: true });
  writeFileSync(join(git, "config"), '[core]\n\tbare = false\n[remote "origin"]\n\turl = git@github.com:acme/atlas.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n' +
    '[remote "fork"]\n\turl = https://t0ken@github.com/kabir/atlas.git\n[submodule "x"]\n\turl = https://github.com/acme/other.git\n');
  mkdirSync(tree);
  writeFileSync(join(tree, ".git"), "gitdir: " + join(git, "worktrees/tree") + "\n");
  writeFileSync(join(git, "worktrees/tree/commondir"), "../..\n");
  const remotes = [same, "github.com/kabir/atlas"];
  for (const folder of [main, join(main, "packages/web"), tree]) assert.deepEqual(remotesOf(folder), remotes, folder);
  assert.deepEqual(remotesOf(dir), []);
  assert.deepEqual(remotesOf(join(dir, "missing")), []);
  assert.ok(sameProject(remotes, [same]) && !sameProject(remotes, []) && !sameProject([], []));
} finally { rmSync(dir, { recursive: true, force: true }); }
console.log("PASS team codes and checkouts");

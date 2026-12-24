import { expect, test } from "bun:test";
import { actionPreview, nativeAction, ownerDecision, redact } from "../src/approvalRelay";
import { ApprovalQueue, pickApproval } from "../src/approval";

const id = "01M9QAPPROVAL0000000000001";
const other = "01M9QAPPROVAL0000000000002";

test("only a message that is nothing but a short yes or no with one ID decides an approval", () => {
  expect(ownerDecision("approve " + id, id)).toBe("approved");
  for (const yes of ["YES " + id, "Approve " + id + ".", "approve " + id + " please", "Yes " + id + " please.", "  approve\t" + id + " \n", "approve " + id.toLowerCase()])
    expect([yes, ownerDecision(yes, id)]).toEqual([yes, "approved"]);
  expect(ownerDecision("deny " + id, id)).toBe("denied");
  expect(ownerDecision("No " + id + " please", id)).toBe("denied");
  // Several lines count line by line.
  const list = "approve " + id + "\r\n\nno " + other + ".";
  expect([ownerDecision(list, id), ownerDecision(list, other)]).toEqual(["approved", "denied"]);
  // One line that is anything else makes the whole message unclear, and so do two answers to one ID.
  for (const text of ["approve " + id + "\nbut wait for me", "Decisions:\napprove " + id, "approve " + id + "\ndeny " + id])
    expect([text, ownerDecision(text, id)]).toEqual([text, null]);
  // Missing, partial or different IDs.
  expect(ownerDecision("approve it", id)).toBeNull();
  expect(ownerDecision("approve " + id.slice(0, 10), id)).toBeNull();
  expect(ownerDecision("approve " + other, id)).toBeNull();
  expect(ownerDecision("approve " + id + "X", id)).toBeNull();
  // Negated, mixed or multi-target text goes to the prompt instead.
  expect(ownerDecision("don't approve " + id, id)).toBeNull();
  expect(ownerDecision("do not approve " + id, id)).toBeNull();
  expect(ownerDecision("approve " + id + " but not the deploy", id)).toBeNull();
  expect(ownerDecision("approve " + id + " and " + other, id)).toBeNull();
  expect(ownerDecision(id, id)).toBeNull();
  expect(ownerDecision("approve x", "x")).toBeNull();
  // Refusals, conditions, questions, quotes and thinking aloud that the independent check of task 394 found read as a yes, and other sentences.
  for (const text of ["I can't approve <ID>", "I won't approve <ID>", "I cannot allow <ID>", "don\u2019t approve <ID>", "approve <ID>, but only if the secret scan is clean",
    "yes <ID>, once I have rotated the key", "hold off, I want to read it before I say yes to <ID>", "what happens when I approve <ID>", "should I approve <ID>?", "approve <ID>?",
    "The worker wrote \"please approve <ID>\". Explain that to me.", "> approve <ID>", "> approve <ID>\nWho wrote this", "\"approve <ID>\"", "yes, go ahead with <ID>", "approve <ID>!",
    "approve <ID> tomorrow", "approve: <ID>", "yes yes <ID>", "approve\n<ID>", "approve\u00a0<ID>", "\u202eapprove <ID>", "\u0430pprove <ID>", "allow <ID>", "reject <ID>", "please approve <ID>"])
    expect([text, ownerDecision(text.replaceAll("<ID>", id), id)]).toEqual([text, null]);
});

test("previews redact credentials and terminal control text and stay bounded", () => {
  const preview = actionPreview("deploy", {
    target: "staging", token: "abc", nested: { password: "p", note: "Bearer abcdefghijklmnop" },
    key: "sk-abcdefghijklmnopqrstuv", url: "https://user:hunter2@example.com/x",
  });
  for (const secret of ["abc\"", "\"p\"", "abcdefghijklmnop", "sk-abcdefghijklmnopqrstuv", "hunter2"])
    expect(preview).not.toContain(secret);
  expect(preview).toContain("staging");
  const shell = actionPreview("bash", { command: "curl -H 'Authorization: Bearer abcdefghijkl' x\u001b[2J" }); // gitleaks:allow (fake test fixture)
  expect(shell).toStartWith("curl -H 'Authorization: ");
  expect(shell).not.toContain("abcdefghijkl");
  // Hidden characters are written out, not dropped: the owner sees that they are there.
  expect(shell).toEndWith("x[U+001B][2J");
  expect(actionPreview("deploy", { target: "\u202egnigats" })).toBe('{"target":"[U+202E]gnigats"}');
  expect(actionPreview("bash", { command: "echo " + "a".repeat(900) }).length).toBeLessThanOrEqual(601);
  expect(redact("GITHUB=ghp_abcdefghijklmnopqrstuvwxyz0123 password=hunter2")).toBe("GITHUB=[hidden] password=[hidden]");
});

test("a relayed worker approval is one prompt in the orchestrator chat until the worker's request resolves", () => {
  const q = new ApprovalQueue("owner");
  const chat = "orchestrator-session";
  q.observe({
    sessionId: chat, kind: "ext.approval.relayed",
    payload: { approvalId: id, tool: "deploy", owner: { kind: "user", id: "owner" }, intent: "@worker: ship",
      relay: { worker: "worker", agentId: "w", preview: "{\"target\":\"prod\",\"token\":\"[hidden]\"}" } },
  });
  // Plain approval events cannot pose as relays, and relays need the relay kind.
  q.observe({ sessionId: chat, kind: "approval.requested",
    payload: { approvalId: other, tool: "x", owner: { kind: "user", id: "owner" }, relay: { worker: "fake" } } });
  q.observe({ sessionId: chat, kind: "ext.approval.relayed",
    payload: { approvalId: other, tool: "x", owner: { kind: "user", id: "owner" } } });
  const current = q.current(chat)!;
  expect(current).toMatchObject({ id, relay: "worker", tool: "deploy", detail: "{\"target\":\"prod\",\"token\":\"[hidden]\"}" });
  // The orchestrator's own turn ending does not clear the worker's request.
  q.observe({ sessionId: chat, kind: "turn.completed", payload: {} });
  expect(q.current(chat)?.id).toBe(id);
  // Typed /approve in this chat can target it by its own ID.
  const pending = [{ id, sessionId: "worker-session" }, { id: other, sessionId: "worker-session" }];
  expect(pickApproval(q.here(pending, chat), chat, id.slice(0, 20))?.id).toBe(id);
  expect(pickApproval(pending, chat, "")).toBeUndefined();
  q.observe({ sessionId: chat, kind: "ext.approval.relay.resolved", payload: { approvalId: id, resolution: "approved" } });
  expect(q.current(chat)).toBeUndefined();
  // Approvals for someone else never prompt this owner.
  q.observe({ sessionId: chat, kind: "ext.approval.relayed",
    payload: { approvalId: other, tool: "x", owner: { kind: "user", id: "guest" }, relay: { worker: "worker" } } });
  expect(q.current(chat)).toBeUndefined();
});

test("a native action shows the whole command and its cwd, or the file and a summary of the change", () => {
  // A long command is shown in full, not cut at the 600-character list preview.
  const long = "for f in " + Array.from({ length: 120 }, (_, i) => "file" + i + ".ts").join(" ") + "; do\n  bun test \"$f\"\ndone";
  const bash = nativeAction("claude.Bash", { command: long, run_in_background: true }, "/work/repo");
  expect(bash).toEqual({ command: long, cwd: "/work/repo", preview: "cwd: /work/repo\nruns in the background\n$ " + long });
  expect(long.length).toBeGreaterThan(1000);
  // Codex reports its own exact cwd; the host passes it, never the model's input.
  expect(nativeAction("codex.commandExecution", { command: "git push", cwd: "/elsewhere", reason: "needs network" }, "/codex/cwd"))
    .toEqual({ command: "git push", cwd: "/codex/cwd", description: "needs network", preview: "cwd: /codex/cwd\n$ git push" });

  const edit = nativeAction("claude.Edit", { file_path: "src/a.ts", old_string: "const a = 1;\nconst b = 2;", new_string: "const a = 3;", replace_all: true }, "/work/repo");
  expect(edit).toEqual({ path: "/work/repo/src/a.ts", change: "Replace 2 lines with 1 line at every match",
    preview: "Edit /work/repo/src/a.ts\nReplace 2 lines with 1 line at every match:\n- const a = 1;\n- const b = 2;\n+ const a = 3;" });
  const big = nativeAction("claude.Write", { file_path: "/w/big.txt", content: Array.from({ length: 40 }, (_, i) => "line " + i).join("\n") });
  expect(big.change).toBe("Create or replace with 40 lines (309 bytes)");
  expect(big.preview.split("\n")).toHaveLength(2 + 12 + 1);
  expect(big.preview).toEndWith("line 11\n…");
  expect(nativeAction("claude.MultiEdit", { file_path: "/w/x.ts", edits: [{ old_string: "a", new_string: "b" }] }).preview)
    .toBe("MultiEdit /w/x.ts\n1 edit:\n- a\n+ b");
  expect(nativeAction("claude.NotebookEdit", { notebook_path: "/w/n.ipynb", cell_id: "c1", new_source: "print(1)", edit_mode: "insert" }).preview)
    .toBe("NotebookEdit /w/n.ipynb\nInsert cell c1:\n+ print(1)");
  expect(nativeAction("codex.fileChange", { reason: "apply patch", grantRoot: "/w" }, "/w")).toEqual({
    description: "apply patch", change: "Apply file changes", path: "/w", cwd: "/w",
    preview: "Apply file changes\nwrite access under: /w\ncwd: /w" });
  // Other tools: their arguments, credential fields hidden.
  const fetch = nativeAction("claude.WebFetch", { url: "https://example.com", api_key: "k-123" });
  expect(fetch.preview).toBe('WebFetch {\n  "url": "https://example.com",\n  "api_key": "[hidden]"\n}');
});

test("a native action redacts credentials and control text everywhere and stays bounded", () => {
  const account = "oat-account-secret-0001";
  const a = nativeAction("claude.Bash", {
    command: "curl -H 'Authorization: Bearer abcdefghijklmnop' https://api.example.com --data token=" + account + " \u001b[2J", // gitleaks:allow (fake test fixture)
    description: "Send it with password=hunter2",
  }, "/w", text => text.replaceAll(account, "[redacted]"));
  for (const secret of ["abcdefghijklmnop", account, "hunter2", "\u001b"]) expect(JSON.stringify(a)).not.toContain(secret);
  expect(a.preview).toStartWith("cwd: /w\n$ curl -H 'Authorization: ");
  const write = nativeAction("claude.Write", { file_path: "/w/.env", content: "GITHUB_TOKEN=ghp_" + "b".repeat(36) + "\n" });
  expect(write.preview).toBe("Write /w/.env\nCreate or replace with 1 line (54 bytes):\nGITHUB_TOKEN=[hidden]");
  const huge = nativeAction("claude.Bash", { command: "echo " + "x".repeat(9000) }, "/w");
  expect(huge.preview.length).toBe(4000);
  expect(huge.preview).toEndWith("…");
  expect(huge.command!.length).toBe(4000);
});

test("a native approval in the owner's own chat shows the host's preview on the terminal card", () => {
  const q = new ApprovalQueue("owner");
  const native = { capability: "native:claude.Bash", tool: "claude.Bash", confirmation: true, owner: { kind: "user", id: "owner" } };
  q.observe({ sessionId: "s", kind: "approval.requested", payload: { ...native, approvalId: id, intent: "Release",
    input: { command: "git push", cwd: "/w", preview: "cwd: /w\n$ git push" } } });
  expect(q.current("s")).toMatchObject({ id, reason: "Release", detail: "cwd: /w\n$ git push" });
  // Only the host's native label uses the preview; an ordinary tool's 'preview' argument does not.
  q.observe({ sessionId: "t", kind: "approval.requested", payload: { ...native, approvalId: other, capability: "policy:deploy", tool: "deploy",
    input: { preview: "looks harmless" } } });
  expect(q.current("t")?.detail).toBe("Tool arguments unavailable");
});

test("a tool approval shows direction marks and invisible characters by their code, because its command can't be refused for them", () => {
  const swap = "copy \u2067\u2066PROD\u2069 to \u2066STAGING\u2069\u2069 #\u200b\b", shown = "copy [U+2067][U+2066]PROD[U+2069] to [U+2066]STAGING[U+2069][U+2069] #[U+200B][U+0008]";
  expect(nativeAction("claude.Bash", { command: swap, description: "to\u2060day" }, "/w")).toEqual({ command: shown, cwd: "/w", description: "to[U+2060]day", preview: "cwd: /w\n$ " + shown });
  expect(actionPreview("bash", { command: swap })).toBe(shown);
  const q = new ApprovalQueue("owner"), at = { sessionId: "s" };
  q.observe({ ...at, kind: "tool.call", payload: { callId: "c", tool: "bash", input: { command: swap } } });
  q.observe({ ...at, kind: "approval.requested", payload: { approvalId: id, callId: "c", tool: "bash", owner: { kind: "user", id: "owner" } } });
  expect(q.current("s")!.detail).toBe(shown);
});

// What the real Claude Code does with LM's hook, for every stand-in that reads its lines from `console` (task 1505). LM's
// first line asks for the folder of each call. It is answered and is no message. `folder(id)` names a call's folder, and
// LM's answer to that is no message either. The code goes in front of the stand-in's own.
export const CLAUDE_FOLDER = `
const folder = (id, cwd = process.cwd(), more = {}) => console.log(JSON.stringify({ type: "control_request", request_id: "folder-" + id,
  request: { subtype: "hook_callback", callback_id: globalThis.folderHook, tool_use_id: id, input: { hook_event_name: "PreToolUse", tool_use_id: id, cwd, ...more } } }));
{
  const lines = console[Symbol.asyncIterator].bind(console);
  console[Symbol.asyncIterator] = async function* () {
    for await (const line of lines()) {
      const m = /"type":"control_re(quest|sponse)"/.test(line) ? JSON.parse(line) : {};
      if (m.type === "control_request" && m.request.subtype === "initialize") {
        globalThis.folderHook = m.request.hooks.PreToolUse[0].hookCallbackIds[0];
        console.log(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response: {} } }));
      } else if (m.type === "control_response" && String(m.response.request_id).startsWith("folder-")) (globalThis.heard ??= []).push(m.response.request_id.slice(7));
      else yield line;
    }
  };
}
`;

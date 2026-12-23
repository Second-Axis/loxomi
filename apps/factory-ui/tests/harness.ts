// Repository-only contract test. No listeners, host files, real providers or worktrees.
import assert from "node:assert/strict";
import { HarnessServer } from "../../../packages/server/src/server";
import {
  AgentLoop, askUserTool, CapabilityBroker, FakeProvider, Ledger, WorkspaceManager,
} from "../../../packages/core/src/index";
import { bridge } from "../lib/bridge";
import { projects } from "../lib/projects";

const ledger = new Ledger(":memory:");
const model = new FakeProvider([
  FakeProvider.toolCall("question", "ask_user", { question:"Continue?" }),
  FakeProvider.text("received"),
]);
const owner = { kind:"user", id:"fixture" } as const;
const host: HarnessServer = new HarnessServer({
  owner, ledger, broker:new CapabilityBroker(), ownerTurnsOnly:true,
  agents: {
    async control() { return Response.json([]); },
    async webhook() { throw Error("Unexpected webhook"); },
    ownerMessage: () => undefined, stop() {},
  },
  makeLoop: (sessionId, log, broker, awaitApproval, _roster, opts) => new AgentLoop({
    sessionId, ledger:log, broker, agent:{ kind:"agent", id:"main" }, provider:model,
    workspaces:new WorkspaceManager("none", async () => { throw Error("Unexpected workspace"); }),
    onApprovalNeeded:awaitApproval, policy:{confirm:{"*":"ask"}},
    tools:[askUserTool({ask:(q,signal) => host.askQuestion(sessionId, q, signal, opts?.streamId)})],
  }),
});
const list = () => projects('{"Test":"/fixture"}');
const project = list()[0]!.id;
async function call(op:string, params:Record<string,unknown> = {}) {
  const request = new Request("http://127.0.0.1:3410/api/factory", {
    method:"POST", headers:{ "content-type":"application/json", "x-factory":"1",
      host:"127.0.0.1:3410", origin:"http://127.0.0.1:3410" },
    body:JSON.stringify({ project, op, ...params }),
  });
  const response = await bridge(request, () => { throw Error("Unexpected socket"); },
    async () => ({base:"http://127.0.0.1:1234",token:host.ownerToken}), list,
    async (url, init) => (await host["route"](new Request(url, init), {upgrade:() => false}))!);
  const data = await response.json();
  assert.equal(response.status, 200, op + " " + JSON.stringify(data));
  return data;
}
try {
  const { sessionId:session } = await call("new");
  assert.equal((await call("directory")).sessions[0].sessionId, session);
  const {streamId:stream} = await call("branch",{session,task:"test"});
  const scope = {session,stream};
  assert.equal((await call("detail",scope)).streams[0].streamId, stream);
  const turn = host.submit(session,owner,"test",stream);
  for (let n = 0; !host.pendingQuestions(session,owner).length && n < 100; n++) await Bun.sleep(5);
  const detail = await call("detail",scope);
  const question = detail.questions[0];
  assert.equal(question?.question, "Continue?");
  assert.equal(question.streamId,stream);
  // Send queues behind the running turn (#745); steering is the explicit steer op.
  assert.equal((await call("steer",{...scope,text:"adjust"})).steered,true);
  assert.equal((await call("answer",{...scope,id:question.id,answer:"yes"})).answered,true);
  await turn.done;
  assert.equal((await call("detail",scope)).questions.length,0);
  assert.ok(ledger.events(session).some(e => e.streamId === stream && e.kind === "message.agent" && e.payload === "received"));
  assert.equal((await call("stop",scope)).interrupted,false);
  assert.equal((await call("merge",{...scope,confirm:stream})).mergeOk,true);
  assert.equal((await call("detail",{session})).streams.length,0);
  console.log("PASS HarnessServer · create, list, branch, pending question, steer, answer, ledger reply, idle interrupt, merge");
} finally { ledger.close(); }

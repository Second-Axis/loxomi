import assert from "node:assert/strict";
import { renderToStaticMarkup } from "react-dom/server";
import Composer from "../app/composer";
import Navigation from "../app/navigation";
import { Button, Picker, UIProvider } from "../app/ui";

const render = (children:React.ReactNode) => renderToStaticMarkup(<UIProvider>{children}</UIProvider>);
const compose = (owner:boolean, running:boolean) => render(
  <Composer target="orchestrator" model="auto" disabled={false} busy={false}
    canChat={owner} owner={owner} running={running} reason={owner ? "" : "Read only"}
    act={async () => undefined} stop={() => {}}/>
);
const buttons = (markup:string) => markup.match(/<button\b[^>]*>/g) ?? [];
// A button's opening tag without its class attribute: assertions see its semantic attributes
// only, never utility class text such as shadcn's `disabled:opacity-50`.
function control(markup:string, label:string) {
  const found = buttons(markup).map(tag => tag.replace(/\sclass="[^"]*"/, ""))
    .find(tag => tag.includes('aria-label="' + label + '"'));
  assert.ok(found, "Missing " + label);
  return found;
}

const probe = (props:React.ComponentProps<typeof Button>) => render(<Button aria-label="Probe" {...props}/>);
assert.match(probe({}), /class="[^"]*disabled:opacity-50/);
assert.match(control(probe({disabled:true}), "Probe"), /disabled/);
assert.doesNotMatch(control(probe({}), "Probe"), /disabled/);
assert.match(control(probe({"aria-disabled":true}), "Probe"), /aria-disabled="true"/);
const decoy = <Button className='aria-[label="Probe"]:bg-muted Probe' aria-label="Other" disabled/>;
assert.throws(() => control(render(decoy), "Probe"), /Missing Probe/);
assert.doesNotMatch(control(render(<>{decoy}<Button aria-label="Probe"/></>), "Probe"), /Other|disabled/);
console.log("PASS control() reads a button's attributes, never its class text");

const running = compose(true, true);
assert.match(control(running, "Model"), /aria-haspopup="menu"/);
assert.match(control(running, "Reasoning effort"), /aria-haspopup="menu"/);
assert.doesNotMatch(control(running, "Stop"), /disabled/);
assert.match(control(running, "Stop"), /data-action="stop"/);
assert.doesNotMatch(running, /Interrupt turn|aria-label="Send message"|>Stop</);
assert.doesNotMatch(compose(true, false), /aria-label="Stop"/);
const viewer = compose(false, false);
for (const label of ["Attach images", "Model", "Reasoning effort", "Send message"]) {
  assert.match(control(viewer, label), /disabled/);
}
assert.match(viewer, /<textarea[^>]*disabled/);
console.log("PASS Composer menus and actions honor turn state and viewer permissions");

const workspace = render(<Picker label="Workspace" value="first" onChange={() => {}}
  options={[{value:"first",label:"Factory"}]}/>);
assert.match(control(workspace, "Workspace"), /aria-haspopup="menu"/);
assert.match(workspace, />Factory</);
const nav = render(<Navigation current="sample" disabled={false} offline={false}
  open={() => {}} createAgent={() => {}} data={{workers:[], sessions:[
    {sessionId:"sample", role:"owner", events:3, running:false, streams:1, members:1},
  ]}}/>);
assert.match(nav, /aria-current="true"/);
assert.match(nav, /Filter agents and sessions/);
assert.match(nav, /Create agent/);
console.log("PASS Workspace picker and session navigation expose current selections");

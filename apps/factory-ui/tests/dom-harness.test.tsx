// #1321 (for #772): a test-only DOM for factory-ui. happy-dom's globals are registered here, at the top
// of this one file, and removed at the end. npm test runs it as its own `bun` step, so nothing leaks
// into the SSR suites. These cases prove that react-dom/client plus the real components/ui parts behave
// in it the way the app relies on: portals, Escape, keyboard menus and focus return. Synthetic fixtures only.
import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register();
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// React reads the DOM globals when it loads, so everything after this point is imported dynamically.
const { default: assert } = await import("node:assert/strict");
const { act, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { Button } = await import("@/components/ui/button");
const { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } = await import("@/components/ui/dialog");
const { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } = await import("@/components/ui/dropdown-menu");
const {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger,
} = await import("@/components/ui/alert-dialog");

async function test(name: string, check: () => Promise<void>) {
  await check();
  console.log("PASS", name);
}

async function mount(node: React.ReactNode) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(node));
  return {
    host,
    async unmount() { await act(async () => root.unmount()); host.remove(); },
  };
}
// Radix moves focus on mount/unmount in effects and in a following timer; let both run.
const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
async function press(target: Element, key: string) {
  await act(async () => { target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); });
  await settle();
}
async function click(target: Element) {
  await act(async () => { (target as HTMLElement).click(); });
  await settle();
}
const active = () => document.activeElement as HTMLElement | null;
const bySlot = (slot: string) => document.querySelector<HTMLElement>(`[data-slot="${slot}"]`);

await test("Dialog: a click opens it in a portal on <body>; Escape closes it and focus returns to the trigger", async () => {
  const view = await mount(<Dialog>
    <DialogTrigger asChild><Button>Open settings</Button></DialogTrigger>
    <DialogContent>
      <DialogTitle>Settings</DialogTitle>
      <DialogDescription>Synthetic dialog.</DialogDescription>
      <input aria-label="Name"/>
    </DialogContent>
  </Dialog>);
  const trigger = view.host.querySelector("button")!;
  trigger.focus();
  assert.equal(active(), trigger);
  assert.equal(bySlot("dialog-content"), null, "closed at rest");

  await click(trigger);
  const content = bySlot("dialog-content");
  assert.ok(content, "open after the click");
  assert.equal(content.getAttribute("role"), "dialog");
  assert.ok(!view.host.contains(content) && content.parentElement === document.body, "portalled to <body>, outside the app root");
  assert.equal(trigger.getAttribute("aria-expanded"), "true");
  assert.ok(content.contains(active()), "focus moved into the dialog");

  await press(active()!, "Escape");
  assert.equal(bySlot("dialog-content"), null, "Escape closed it");
  assert.equal(trigger.getAttribute("aria-expanded"), "false");
  assert.equal(active(), trigger, "focus is back on the trigger");
  await view.unmount();
});

await test("DropdownMenu: Enter or ArrowDown opens it from the keyboard, arrows move, Enter selects and closes, focus returns", async () => {
  const picked: string[] = [];
  function Menu() {
    const [value, setValue] = useState("none");
    return <DropdownMenu>
      <DropdownMenuTrigger asChild><Button>View: {value}</Button></DropdownMenuTrigger>
      <DropdownMenuContent>
        {["All", "Compact", "Raw"].map(label => <DropdownMenuItem key={label}
          onSelect={() => { picked.push(label); setValue(label); }}>{label}</DropdownMenuItem>)}
      </DropdownMenuContent>
    </DropdownMenu>;
  }
  const view = await mount(<Menu/>);
  const trigger = view.host.querySelector("button")!;
  const items = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].map(item => item.textContent);

  for (const opener of ["ArrowDown", "Enter"]) {
    trigger.focus();
    await press(trigger, opener);
    const menu = document.querySelector<HTMLElement>('[role="menu"]');
    assert.ok(menu, opener + " opens the menu");
    assert.ok(!view.host.contains(menu) && document.body.contains(menu), "portalled to <body>");
    assert.equal(trigger.getAttribute("aria-expanded"), "true");
    assert.deepEqual(items(), ["All", "Compact", "Raw"]);
    assert.equal(active()?.textContent, "All", opener + ": the first item has focus");
    await press(active()!, "Escape");
    assert.equal(document.querySelector('[role="menu"]'), null, "Escape closes it");
    assert.equal(active(), trigger, "focus is back on the trigger after Escape");
  }

  await press(trigger, "ArrowDown");
  await press(active()!, "ArrowDown");
  assert.equal(active()?.textContent, "Compact", "ArrowDown moves to the next item");
  await press(active()!, "ArrowDown");
  assert.equal(active()?.textContent, "Raw");
  await press(active()!, "ArrowUp");
  assert.equal(active()?.textContent, "Compact", "ArrowUp moves back");
  await press(active()!, "Enter");
  assert.deepEqual(picked, ["Compact"], "Enter selects the focused item once");
  assert.equal(document.querySelector('[role="menu"]'), null, "and closes the menu");
  assert.equal(active(), trigger, "focus is back on the trigger after selecting");
  assert.equal(trigger.textContent, "View: Compact");
  await view.unmount();
});

await test("AlertDialog: opening it focuses Cancel first; Cancel closes without the action, focus returns", async () => {
  const confirmed: string[] = [];
  const view = await mount(<AlertDialog>
    <AlertDialogTrigger asChild><Button>Remove</Button></AlertDialogTrigger>
    <AlertDialogContent>
      <AlertDialogHeader>
        <AlertDialogTitle>Remove this item?</AlertDialogTitle>
        <AlertDialogDescription>Synthetic confirmation.</AlertDialogDescription>
      </AlertDialogHeader>
      <AlertDialogFooter>
        <AlertDialogCancel>Cancel</AlertDialogCancel>
        <AlertDialogAction onClick={() => confirmed.push("remove")}>Remove</AlertDialogAction>
      </AlertDialogFooter>
    </AlertDialogContent>
  </AlertDialog>);
  const trigger = view.host.querySelector("button")!;
  trigger.focus();
  await click(trigger);
  const content = bySlot("alert-dialog-content");
  assert.ok(content && content.getAttribute("role") === "alertdialog", "open");
  assert.equal(active(), bySlot("alert-dialog-cancel"), "Cancel has focus first, before the action");
  await click(active()!);
  assert.equal(bySlot("alert-dialog-content"), null, "Cancel closed it");
  assert.deepEqual(confirmed, [], "without running the action");
  assert.equal(active(), trigger, "focus is back on the trigger");
  await view.unmount();
});

assert.equal(document.body.children.length, 0, "every case cleaned up after itself");
await GlobalRegistrator.unregister();
assert.equal(typeof (globalThis as { document?: unknown }).document, "undefined", "globals removed at the end");
console.log("PASS happy-dom globals registered only for this file and removed at the end");

// #1321 for #1266 (M1): the real app/ui.tsx wrappers in happy-dom. Keyboard paths, focus, Escape order
// against page.tsx's listener, and a Mantine Select inside the Dialog wrapper. Out of scope: appearance,
// stacking over the mobile Drawer, the tooltip delay. Registers happy-dom's globals for this file only.
// Synthetic fixtures only.
import { GlobalRegistrator } from "@happy-dom/global-registrator";

GlobalRegistrator.register();
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { default: assert } = await import("node:assert/strict");
const { act, useState } = await import("react");
const { createRoot } = await import("react-dom/client");
const { Select } = await import("@mantine/core");
const { Popover, PopoverContent, PopoverTrigger } = await import("@/components/ui/popover");
const { Button: UIButton } = await import("@/components/ui/button");
const { Confirm, Dialog, Picker, UIProvider, overlayActive } = await import("../app/ui");

async function test(name: string, check: () => Promise<void>) {
  await check();
  console.log("PASS", name);
}

async function mount(node: React.ReactNode) {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<UIProvider>{node}</UIProvider>));
  return { host, async unmount() { await act(async () => root.unmount()); host.remove(); } };
}
// Radix and Mantine move focus and finish transitions in effects, timers and animation frames.
const settle = (ms = 40) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
// Browsers set both key and code; Mantine's combobox reads code, Radix reads key.
async function press(target: Element, key: string) {
  const code = key === " " ? "Space" : key;
  await act(async () => { target.dispatchEvent(new KeyboardEvent("keydown", { key, code, bubbles: true, cancelable: true })); });
  await settle();
}
async function click(target: Element) {
  await act(async () => { (target as HTMLElement).click(); });
  await settle();
}
const active = () => document.activeElement as HTMLElement | null;
const menu = () => document.querySelector<HTMLElement>('[role="menu"]');
const bySlot = (slot: string) => document.querySelector<HTMLElement>(`[data-slot="${slot}"]`);

// page.tsx l.160: the workspace's Escape listener, verbatim in its checks.
let reached = 0;
const workspaceEscape = (event: KeyboardEvent) => {
  if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.repeat || overlayActive()) return;
  event.preventDefault();
  reached++;
};
document.addEventListener("keydown", workspaceEscape);

const views = [{ value: "all", label: "All" }, { value: "compact", label: "Compact" }, { value: "raw", label: "Raw" }];
const changes: string[] = [];
function ViewPicker({ disabled = false }: { disabled?: boolean }) {
  const [value, setValue] = useState("compact");
  return <Picker label="Activity view" value={value} disabled={disabled} options={views}
    onChange={next => { changes.push(next); setValue(next); }}/>;
}

await test("Picker: Enter and ArrowDown open it, arrows move, Enter on another option changes once, the current one or Escape changes nothing, focus returns; disabled never opens", async () => {
  changes.length = 0;
  const view = await mount(<ViewPicker/>);
  const trigger = view.host.querySelector<HTMLElement>("button.picker")!;
  trigger.focus();

  await press(trigger, "Enter");
  assert.ok(menu(), "Enter opens it");
  assert.equal(active()?.textContent, "All", "the first item has focus");
  await press(active()!, "ArrowDown");
  assert.equal(active()?.textContent, "Compact");
  assert.equal(active()?.getAttribute("aria-current"), "true", "the current option");
  await press(active()!, "Enter");
  assert.deepEqual(changes, [], "Enter on the current option changes nothing");
  assert.equal(menu(), null, "and closes");
  assert.equal(active(), trigger, "focus is back on the .picker trigger");

  await press(trigger, "ArrowDown");
  assert.ok(menu(), "ArrowDown opens it");
  await press(active()!, "ArrowDown");
  await press(active()!, "ArrowDown");
  assert.equal(active()?.textContent, "Raw");
  await press(active()!, "ArrowUp");
  await press(active()!, "ArrowDown");
  await press(active()!, "Enter");
  assert.deepEqual(changes, ["raw"], "Enter on another option fires onChange once");
  assert.equal(menu(), null);
  assert.equal(active(), trigger);
  assert.match(trigger.textContent ?? "", /Raw/, "the trigger shows the new value");

  await press(trigger, "Enter");
  await press(active()!, "ArrowDown");
  await press(active()!, "Escape");
  assert.equal(menu(), null, "Escape closes it");
  assert.deepEqual(changes, ["raw"], "without a change");
  assert.equal(active(), trigger);
  await view.unmount();

  const off = await mount(<ViewPicker disabled/>);
  const dead = off.host.querySelector<HTMLElement>("button.picker")!;
  assert.ok(dead.hasAttribute("disabled"));
  for (const key of ["Enter", "ArrowDown", " "]) await press(dead, key);
  await click(dead);
  assert.equal(menu(), null, "a disabled Picker doesn't open");
  await off.unmount();
});

let closes = 0;
function DialogHost({ children }: { children?: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  return <>
    <button id="opener" onClick={() => setOpen(true)}>Add project</button>
    {open && <Dialog title="Add a local project" close={() => { closes++; setOpen(false); }}>
      {children ?? <><input aria-label="Path"/><input aria-label="Name"/></>}
    </Dialog>}
  </>;
}

await test("Dialog: opened from a focused button, the first field gets focus; Escape calls close() once; after the host unmounts it, focus lands once, on the opener", async () => {
  closes = 0;
  const view = await mount(<DialogHost/>);
  const opener = view.host.querySelector<HTMLElement>("#opener")!;
  opener.focus();
  await click(opener);
  assert.ok(bySlot("dialog-content"), "open");
  assert.equal(active()?.getAttribute("aria-label"), "Path", "the first field has focus");

  const landed: Element[] = [];
  const track = (event: FocusEvent) => landed.push(event.target as Element);
  document.addEventListener("focusin", track);
  await press(active()!, "Escape");
  await settle(80); // the wrapper's requestAnimationFrame
  document.removeEventListener("focusin", track);
  assert.equal(closes, 1, "close() exactly once");
  assert.equal(bySlot("dialog-content"), null, "the host unmounted it");
  assert.deepEqual(landed, [opener], "one focus target after closing: the opener, nothing in between");
  assert.equal(active(), opener);
  await view.unmount();
});

await test("Confirm: Cancel has focus first and never confirms; the action confirms exactly once; a disabled trigger can't open it", async () => {
  let confirmed = 0;
  const view = await mount(<Confirm title="Remove Kabir?" description="They lose access." action="Remove teammate"
    disabled={false} onConfirm={() => confirmed++}>Remove</Confirm>);
  const trigger = view.host.querySelector<HTMLElement>("button")!;
  trigger.focus();
  await click(trigger);
  assert.ok(bySlot("alert-dialog-content"));
  assert.equal(active(), bySlot("alert-dialog-cancel"), "Cancel first");
  await click(active()!);
  assert.equal(bySlot("alert-dialog-content"), null);
  assert.equal(confirmed, 0, "Cancel never confirms");
  assert.equal(active(), trigger, "focus is back on the trigger");
  await click(trigger);
  await click(bySlot("alert-dialog-action")!);
  assert.equal(confirmed, 1, "the action confirms once");
  assert.equal(bySlot("alert-dialog-content"), null);
  await view.unmount();

  const off = await mount(<Confirm title="Remove Kabir?" description="They lose access." action="Remove teammate"
    disabled onConfirm={() => confirmed++}>Remove</Confirm>);
  const dead = off.host.querySelector<HTMLElement>("button")!;
  await click(dead);
  await press(dead, "Enter");
  assert.equal(bySlot("alert-dialog-content"), null, "a disabled trigger can't open it");
  assert.equal(confirmed, 1);
  await off.unmount();
});

await test("Escape order: an open Picker, Dialog, Confirm or shadcn Popover keeps Escape from page.tsx's listener; the next Escape after it closes reaches it", async () => {
  reached = 0;
  const view = await mount(<>
    <ViewPicker/>
    <DialogHost/>
    <Confirm title="Merge into main?" description="Merges it." action="Merge" disabled={false} onConfirm={() => {}}>Merge</Confirm>
    <Popover><PopoverTrigger asChild><UIButton>Details</UIButton></PopoverTrigger><PopoverContent>Synthetic popover</PopoverContent></Popover>
  </>);
  const [picker, , merge, details] = [...view.host.querySelectorAll<HTMLElement>("button")];
  const opener = view.host.querySelector<HTMLElement>("#opener")!;
  const overlays: [string, HTMLElement, () => Promise<void>, string][] = [
    ["Picker", picker!, () => press(picker!, "Enter"), "dropdown-menu-content"],
    ["Dialog", opener, () => click(opener), "dialog-content"],
    ["Confirm", merge!, () => click(merge!), "alert-dialog-content"],
    ["Popover (no app classes)", details!, () => click(details!), "popover-content"],
  ];
  for (const [name, trigger, open, slot] of overlays) {
    assert.equal(overlayActive(), false, name + ": nothing open yet");
    trigger.focus();
    await open();
    const content = bySlot(slot);
    assert.ok(content, name + " is open");
    assert.equal(overlayActive(), true, name + ": overlayActive() while open");
    // Presence keeps closing content mounted, data-state="closed", for its exit animation.
    const closing = content.cloneNode(true) as HTMLElement;
    closing.setAttribute("data-state", "closed");
    await press(active()!, "Escape");
    assert.equal(reached, 0, name + ": Escape stayed with the overlay");
    assert.equal(bySlot(slot), null, name + " closed");
    assert.equal(overlayActive(), false, name + ": overlayActive() false once closed");
    document.body.append(closing);
    assert.equal(overlayActive(), false, name + ": closing content doesn't hold Escape");
    closing.remove();
    await press(active() ?? document.body, "Escape");
    assert.equal(reached, 1, name + ": the next Escape reaches the workspace");
    reached = 0;
  }
  await view.unmount();
});

await test("Mantine Select inside the Dialog wrapper: Escape closes only the open Select, a clicked option selects with the Dialog open, a second Escape closes the Dialog", async () => {
  closes = 0;
  const picked: string[] = [];
  function Form() {
    const [mode, setMode] = useState("auto");
    return <Select label="Wake mode" value={mode} onChange={value => { if (value) { picked.push(value); setMode(value); } }}
      data={[{ value: "auto", label: "Automatic" }, { value: "manual", label: "Manual" }]}/>;
  }
  const view = await mount(<DialogHost><Form/></DialogHost>);
  const opener = view.host.querySelector<HTMLElement>("#opener")!;
  opener.focus();
  await click(opener);
  const input = bySlot("dialog-content")!.querySelector<HTMLInputElement>("input")!;
  input.focus();
  // The combobox store's open state, as Mantine marks it on the input. (Mantine keeps the options
  // mounted; happy-dom never runs its dropdown transition to visible, so visibility isn't asserted.)
  const selectOpen = () => input.getAttribute("data-expanded") === "true" && input.getAttribute("data-mantine-stop-propagation") === "true";

  assert.equal(selectOpen(), false);
  await press(input, "ArrowDown");
  assert.ok(selectOpen(), "the Select is open");
  await press(input, "Escape");
  assert.ok(bySlot("dialog-content"), "Escape in the open Select left the Dialog open");
  assert.equal(closes, 0);
  assert.equal(selectOpen(), false, "and closed the Select");

  await press(input, "ArrowDown");
  assert.ok(selectOpen());
  const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(o => o.textContent === "Manual")!;
  assert.ok(option, "options render");
  assert.ok(!bySlot("dialog-content")!.contains(option), "Mantine portals the options out of the Dialog");
  await act(async () => {
    for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup"])
      option.dispatchEvent(new (type.startsWith("pointer") ? PointerEvent : MouseEvent)(type, { bubbles: true, cancelable: true, button: 0 }));
    option.click();
  });
  await settle();
  assert.deepEqual(picked, ["manual"], "the clicked option is selected");
  assert.equal(selectOpen(), false, "and the Select closed");
  assert.equal(input.value, "Manual");
  // The Dialog stays open because the options, portalled from inside it, are in its React tree, so Radix
  // counts the press as inside. The [data-portal] outside-click guard is a second line, not exercised here.
  assert.ok(bySlot("dialog-content"), "the Dialog stayed open");
  assert.equal(closes, 0);

  await press(input, "Escape");
  assert.equal(closes, 1, "a second Escape closes the Dialog");
  assert.equal(bySlot("dialog-content"), null);
  await view.unmount();
});

document.removeEventListener("keydown", workspaceEscape);
await GlobalRegistrator.unregister();
console.log("PASS happy-dom globals registered only for this file and removed at the end");

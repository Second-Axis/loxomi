// Open shadcn overlays by their content part. Tooltips aren't listed: Radix dismisses a tooltip
// on Escape itself, and a hover tooltip must not hold the workspace's own Escape.
const radixOverlays = ["dialog", "alert-dialog", "sheet", "dropdown-menu", "popover", "select"]
  .map(part => `[data-slot="${part}-content"][data-state="open"]`);
// The Mantine-era selectors also match the wrappers' Radix content, which stays mounted with
// data-state="closed" during its exit animation. Closing content no longer owns Escape.
const overlays = ['.modal', '.menuSurface', '[role="menu"]', '[role="listbox"]']
  .map(selector => selector + ':not([data-state="closed"])').concat(radixOverlays).join(", ");

// A menu or dialog owns Escape before the workspace or the running turn. Radix overlays also mark
// the Escape they handle (preventDefault), which page.tsx and conversation.tsx check first.
export function overlayActive() {
  return !!document.querySelector(overlays);
}

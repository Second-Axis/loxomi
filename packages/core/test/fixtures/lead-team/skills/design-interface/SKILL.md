---
name: design-interface
description: "Use when designing or changing a screen, information hierarchy, interactive control, live update, keyboard path or recovery state."
---

# Design from the user's next action

Name the person, their immediate question and the action they need to complete. Read the neighboring components, design tokens, copy and interaction conventions. Choose an existing pattern first. Explain what the new interaction contributes.

## Specify before implementing

- Identify the primary information, primary action and secondary detail. Keep repeated controls in predictable positions. Give destructive and reversible actions distinct wording.
- Map idle, pending, populated, empty, failed and stale states where relevant. For each, identify what remains usable, the single piece of feedback the user needs and the recovery action.
- Specify what owns focus on open, submit, error and close. Preserve unfinished input, selection and scroll intent across live changes. Provide a keyboard path and accessible control names.
- Plan for long identifiers, wrapping text, constrained width and zoom. Use semantic structure, existing spacing and type scales. Convey status with text as well as color.

For a decision card, the user should be able to tell who requested what and which action applies. Keep the actionable change visible. Show the exact details on demand. Disable duplicate submission while pending. Handle a decision already resolved by another client.

## Verify

Exercise transitions through state tests or component tests. Cover a delayed or duplicate update. Check accessible names, typed inputs, event handling and build output. Follow current owner instructions for any visual inspection. Report the checks performed and any appearance or device behavior that remains unverified.

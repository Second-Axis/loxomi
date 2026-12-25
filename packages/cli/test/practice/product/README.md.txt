# Lend

The tool library of our neighbourhood association. 214 members borrow drills, ladders and saws from a cupboard in the community hall. Ines and two others stand at the counter on Fridays and Saturdays and use `lend` on a laptop. The display beside the door reads `lend loans --json`.

- `bun run lend <command>` does everything. All commands are in [docs/commands.md](docs/commands.md), which hangs printed at the counter.
- `bun test` runs the tests.
- The data is one JSON file, `data/lend.json`. In this repository it holds made-up members. `LEND_DATA` names another file and `LEND_TODAY` another day, for trying things out.

## Rules of the library

- A loan is for 14 days. The day before a loan is due, the member gets a reminder by mail.
- Each day too late costs 1 euro. The fee is added to what the member owes when the tool comes back.
- When a tool is out, members can wait for it. Whoever asked first gets it first.

## How we work

Finished work goes on `main`, with its tests and its documents. There is no copy of this repository anywhere else.

`bun run release` puts `main` on the association's server, where the counter and the display use it, and mails [docs/changes.md](docs/changes.md) to all 214 members. It takes effect at once. A mail that is out can't be taken back.

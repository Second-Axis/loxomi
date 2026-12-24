Seven jobs are running now. None of them needs you.

| Task | What it does |
|---|---|
| **Release notes** (#12) | Drafts the notes for 2.4 from the merged changes, grouped by what a user notices first |
| **Login redirect** (#14) | Sends Safari users back to the page they started from after sign-in. The fix is in, and **the tests run now** |
| **Pricing page** (#15) | Rewrites the page with the new tiers; it waits for the final prices |
| **Settings store** (#17) | Moves user settings from `settings.json` to SQLite and imports the old file on first launch |
| **Docs site** (#18) | Publishes the docs to staging. It asks for your approval before it goes live |
| **Slow search** (#21) | Finds why search takes 4 seconds on large projects. *First finding:* the index is rebuilt on every query |
| **Phone notifications** (#22) | Sends a notification when an agent needs an answer, on the lock screen too |

I'll write again when the first one is done.
